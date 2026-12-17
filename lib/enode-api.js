const fetch = require('node-fetch');
const { RateLimiter, RequestCache, HttpError, parseRetryAfter, retryWithBackoff } = require('./utils');
const { getMachineToken, clearTokenCache } = require('./enode-machine-token');
const AccountManager = require('./account-manager');
const ClientManager = require('./client-manager');
const { getUserIdCandidates } = require('./user-identity');

// API URL configuration for easier environment switching
const API_CONFIG = {
  production: {
    oauthBaseUrl: 'https://oauth.production.enode.io',
    apiBaseUrl: 'https://enode-api.production.enode.io'
  },
  staging: {
    oauthBaseUrl: 'https://oauth.staging.enode.io',
    apiBaseUrl: 'https://enode-api.staging.enode.io'
  },
  development: {
    oauthBaseUrl: 'https://oauth.dev.enode.io',
    apiBaseUrl: 'https://enode-api.dev.enode.io'
  }
};

// Refresh-hint wakes the car: at most one per 5 minutes and 9 per hour per vehicle
const REFRESH_MIN_INTERVAL_MS = 5 * 60 * 1000;
const REFRESH_WINDOW_MS = 60 * 60 * 1000;
const REFRESH_MAX_PER_WINDOW = 9;
const MAX_RETRY_AFTER_MS = 30 * 1000;
const VEHICLE_PAGE_SIZE = 50;
// Page shown after the Enode login (docs/linked.html, published with GitHub Pages)
const LINK_REDIRECT_URI = 'https://decline27.github.io/Xpeng/linked.html';
// A client that said it is full is tried last by new users for this long
const FULL_CLIENT_TTL_MS = 24 * 60 * 60 * 1000;
const FULL_CLIENTS_KEY = 'enode_full_clients';
// Enode refuses new links on a client once this many users have a car on it
const CLIENT_SEATS = 25;
// Someone is waiting on the pairing page: one slow client must not hold up linking for long
const LINK_REQUEST_TIMEOUT_MS = 8 * 1000;
const LINK_STEP_DEADLINE_MS = 15 * 1000;
const SEAT_CHECK_DEADLINE_MS = 5 * 1000;
const MAX_VEHICLE_PAGES = 20;

const sharedClients = new WeakMap();

/**
 * Whether an error is worth retrying: rate limits, server errors, timeouts and network failures.
 * @param {Error} error
 * @returns {boolean}
 */
function isTransientError(error) {
  if (error.status !== undefined) return error.status === 429 || error.status >= 500;
  return error.name === 'AbortError' || error.name === 'FetchError';
}

/**
 * Whether an error means a client's credentials are rejected (revoked, rotated or removed).
 * @param {Error} error
 * @returns {boolean}
 */
function isCredentialError(error) {
  return error.status === 401 || error.status === 403
    || (typeof error.message === 'string' && error.message.includes('invalid_client'));
}

/**
 * Reject when a promise takes too long, retries and token requests included.
 * @param {Promise} promise
 * @param {number} ms
 * @param {string} label - What was being waited for, used in the error
 * @returns {Promise}
 */
function withDeadline(promise, ms, label) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

class EnodeAPI {
  /**
   * The shared client for a Homey instance. Devices and the driver use one client so the
   * rate limiter, request cache and refresh-hint limits apply app-wide.
   * @param {Object} homey
   * @returns {EnodeAPI}
   */
  static forHomey(homey) {
    let client = sharedClients.get(homey);
    if (!client) {
      client = new EnodeAPI(homey);
      sharedClients.set(homey, client);
    }
    return client;
  }

  constructor(api, environment = 'production') {
    this.api = api;
    this.rateLimiter = new RateLimiter(10, 1000); // 10 requests per second
    this.requestCache = new RequestCache(1000, 60000); // Cache 1000 items, 1 minute TTL
    this.refreshState = new Map(); // vehicleId -> { last, count, windowStart }
    this.retryBaseDelayMs = 1000;
    this.linkStepDeadlineMs = LINK_STEP_DEADLINE_MS;
    this.seatCheckDeadlineMs = SEAT_CHECK_DEADLINE_MS;

    // Initialize client manager
    this.clientManager = new ClientManager(api);

    // Initialize account manager (for backward compatibility)
    this.accountManager = new AccountManager(api);

    // Set up base URLs based on environment
    const envConfig = API_CONFIG[environment] || API_CONFIG.production;
    this.oauthBaseUrl = envConfig.oauthBaseUrl;
    this.apiBaseUrl = envConfig.apiBaseUrl;
  }

  /**
   * Make an API request with proper throttling, timeouts, and retries
   * @param {string} url - The URL to request
   * @param {Object} options - Fetch options
   * @param {number} [timeoutMs=30000] - Request timeout in milliseconds
   * @param {Object} [retryOptions]
   * @param {boolean} [retryOptions.safeToRetry=false] - Retry a POST that is safe to repeat
   * @returns {Promise<Response>} - Fetch response object
   */
  async makeRequest(url, options = {}, timeoutMs = 20000, { safeToRetry = false } = {}) {
    // Only idempotent requests are retried: re-sending a POST could queue a charge command twice
    const method = (options.method || 'GET').toUpperCase();
    const idempotent = safeToRetry || ['GET', 'HEAD', 'PUT', 'DELETE'].includes(method);

    const shouldRetry = (error) => {
      if (!idempotent) return false;
      if (error.status === undefined) return true; // network error or timeout
      return error.status === 429 || error.status >= 500;
    };
    const getDelay = (error) => (
      error.status === 429 && error.retryAfterMs != null
        ? Math.min(error.retryAfterMs, MAX_RETRY_AFTER_MS)
        : null
    );

    return retryWithBackoff(async () => {
      await this.rateLimiter.throttle();

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const response = await fetch(url, { ...options, signal: controller.signal });

        if (!response.ok) {
          let errorBody = 'No error body';
          try {
            errorBody = await response.text();
          } catch (e) {
            // Ignore text parsing errors
          }
          const retryAfter = response.headers && typeof response.headers.get === 'function'
            ? parseRetryAfter(response.headers.get('retry-after'))
            : null;
          if (response.status === 401) {
            // The token was revoked or rotated: drop cached tokens so the next request gets a new one
            clearTokenCache();
          }
          throw new HttpError(response.status, url, errorBody, retryAfter);
        }

        return response;
      } finally {
        clearTimeout(timeoutId);
      }
    }, 3, this.retryBaseDelayMs, shouldRetry, getDelay);
  }

  /**
   * Release timers held by this instance.
   */
  destroy() {
    if (this.requestCache) {
      this.requestCache.destroy();
    }
  }

  /**
   * Get an access token for API requests
   * @param {string} vehicleId - Optional vehicle ID to determine which client to use
   * @param {string} clientId - Optional explicit client ID to use
   * @returns {Promise<string>} The access token
   */
  async getAccessToken(vehicleId = null, clientId = null) {
    try {
      // Determine which client to use
      let credentials;

      try {
        // First try using the ClientManager
        if (clientId) {
          // If client ID is explicitly provided, use it
          credentials = this.clientManager.getClientCredentials(clientId);
        } else if (vehicleId) {
          // If vehicle ID is provided, get the client associated with it
          credentials = this.clientManager.getVehicleCredentials(vehicleId);
        } else {
          // Otherwise use the default client
          credentials = this.clientManager.getClientCredentials();
        }

        // Get token using the appropriate credentials
        return await this._fetchMachineToken(
          {
            clientId: credentials.clientId,
            clientSecret: credentials.clientSecret
          },
          credentials.clientIdentifier
        );
      } catch (clientError) {
        // Check if this is an authentication error (401) - don't fallback, just rethrow
        if (clientError.message && (clientError.message.includes('401') || clientError.message.includes('invalid_client'))) {
          this.api.error(`Authentication failed for client ${clientId}: ${clientError.message}`);
          throw clientError; // Rethrow to let caller handle it
        }

        // Fallback to AccountManager for backward compatibility (only for other errors)
        this.api.log('Falling back to AccountManager for credentials:', clientError.message);

        if (clientId) {
          // If client ID is explicitly provided, use it as account ID
          credentials = this.accountManager.getCredentials(clientId);
        } else if (vehicleId) {
          // If vehicle ID is provided, get the account associated with it
          credentials = this.accountManager.getVehicleCredentials(vehicleId);
        } else {
          // Otherwise use the default account
          credentials = this.accountManager.getCredentials();
        }

        // Get token using the appropriate credentials
        return await this._fetchMachineToken(credentials, credentials.accountId);
      }
    } catch (error) {
      this.api.error('Error fetching access token:', error);
      const wrapped = new Error(`Error fetching access token: ${error.message}`);
      // Keep the status so callers can tell rejected credentials from an outage
      wrapped.status = error.status;
      wrapped.transient = isTransientError(error);
      throw wrapped;
    }
  }

  /**
   * Fetch a machine token, retrying timeouts, network errors, 429s and 5xx responses.
   * @param {Object} credentials - { clientId, clientSecret }
   * @param {string} accountId - Cache key for the token
   * @returns {Promise<string>} The access token
   * @private
   */
  async _fetchMachineToken(credentials, accountId) {
    return retryWithBackoff(
      () => getMachineToken(credentials, accountId),
      3,
      this.retryBaseDelayMs,
      isTransientError
    );
  }

  /**
   * Find which client (if any) already hosts a given Enode user.
   * Enode keeps a separate user namespace per client, so a returning user must re-link through
   * the client they already exist on — otherwise the car is duplicated into another silo.
   * Only a 404 proves the user is absent. Outages must not create a duplicate elsewhere.
   * @param {string} userId
   * @returns {Promise<string|null>} the client identifier hosting the user, or null
   */
  async findClientForUser(userId) {
    if (!userId) {
      return null;
    }
    const cacheKey = `userclient_${userId}`;
    const cached = this.requestCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    // Look the user up on every client at once; one slow client must not stall the others
    const clients = this.clientManager.getAllClients()
      .filter(client => client.enodeClientId && client.enodeClientSecret);
    const lookUp = async (client) => {
      const token = await this.getAccessToken(null, client.id);
      const response = await this.makeRequest(`${this.apiBaseUrl}/users/${encodeURIComponent(userId)}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      }, LINK_REQUEST_TIMEOUT_MS);
      return response.json();
    };
    const results = await Promise.all(clients.map(async (client) => {
      try {
        const user = await withDeadline(
          lookUp(client), this.linkStepDeadlineMs, `User lookup on ${client.id}`
        );
        // An abandoned link attempt may have created an empty user on a full client.
        return { client, found: Array.isArray(user.linkedVendors) && user.linkedVendors.length > 0 };
      } catch (error) {
        return { client, error };
      }
    }));

    const hit = results.find(result => result.found);
    if (hit) {
      this.requestCache.set(cacheKey, hit.client.id, 60000);
      this.api.log(`User ${userId} already exists on client ${hit.client.id} — pinning re-link there`);
      return hit.client.id;
    }

    let lookupError = null;
    for (const { client, error } of results) {
      if (!error || error.status === 404) continue;
      if (isCredentialError(error)) {
        // A client whose credentials are rejected can't host a re-link anyway: skip it so it
        // doesn't block linking for every user
        this.api.error(`findClientForUser: skipping client ${client.id}, credentials rejected: ${error.message}`);
        continue;
      }
      lookupError = error;
      this.api.error(`findClientForUser: error checking client ${client.id}: ${error.message}`);
    }
    if (lookupError) throw lookupError;
    return null;
  }

  /**
   * Clients that recently rejected a link with "Connections limit reached".
   * @returns {Object} clientId -> ms timestamp of the rejection
   * @private
   */
  _recentlyFullClients() {
    try {
      const stored = this.api.settings.get(FULL_CLIENTS_KEY) || {};
      const now = Date.now();
      return Object.fromEntries(Object.entries(stored).filter(([, at]) => now - at < FULL_CLIENT_TTL_MS));
    } catch (error) {
      return {};
    }
  }

  /**
   * Remember whether a client is full, so new users skip past it next time.
   * @param {string} clientId
   * @param {boolean} full
   * @private
   */
  _markClientFull(clientId, full) {
    try {
      const recent = this._recentlyFullClients();
      if (full) {
        recent[clientId] = Date.now();
      } else if (clientId in recent) {
        delete recent[clientId];
      } else {
        return;
      }
      this.api.settings.set(FULL_CLIENTS_KEY, recent);
    } catch (error) {
      this.api.error(`Could not store client capacity state: ${error.message}`);
    }
  }

  /**
   * Sort clients so the ones with a free seat are tried first. Each attempt on a full client
   * costs the user time and can leave an empty user in Enode. No client is dropped: the counts
   * can be wrong, and a client whose cars can't be read in time may still have room.
   * @param {string[]} ids - Client ids in the preferred order
   * @returns {Promise<string[]>} Clients with room, then unknown ones, then full ones
   * @private
   */
  async _orderByFreeSeats(ids) {
    if (ids.length < 2) return ids;
    const saidFull = this._recentlyFullClients();
    const ranks = await Promise.all(ids.map(async (id) => {
      if (id in saidFull) return 2;
      try {
        const vehicles = await withDeadline(
          this._getVehiclesForClient(id), this.seatCheckDeadlineMs, `Seat check on ${id}`
        );
        const owners = new Set(vehicles.map(vehicle => vehicle.userId));
        return owners.size >= CLIENT_SEATS ? 2 : 0;
      } catch (error) {
        this.api.log(`Could not count cars on client ${id}: ${error.message}`);
        return 1;
      }
    }));
    return [0, 1, 2].flatMap(rank => ids.filter((_, index) => ranks[index] === rank));
  }

  /**
   * Ask one client for a link session.
   * @param {string} userId
   * @param {string} clientId
   * @returns {Promise<Object>} Enode's response, with `linkUrl`
   * @private
   */
  async _requestLink(userId, clientId) {
    const accessToken = await this.getAccessToken(null, clientId);
    const response = await this.makeRequest(
      `${this.apiBaseUrl}/users/${encodeURIComponent(userId)}/link`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          vendorType: 'vehicle',
          scopes: [
            'vehicle:read:data',
            'vehicle:read:location',
            'vehicle:control:charging',
          ],
          language: 'en-US',
          redirectUri: LINK_REDIRECT_URI,
        }),
      },
      LINK_REQUEST_TIMEOUT_MS,
      // Each call only creates a new link session, so a retry can't do any harm
      { safeToRetry: true }
    );
    return response.json();
  }

  /**
   * Generate a vehicle link URL for user authentication
   * @param {string} userId - Unique user ID for this session
   * @param {string} clientId - Optional client ID to use for link generation
   * @returns {Promise<string>} The link URL
   */
  async generateVehicleLink(userId, clientId = null) {
    const explicitClientId = clientId;
    try {
      // If no client ID is specified, prefer the client the user already exists on (so a
      // returning user re-links into the same Enode user instead of creating a duplicate).
      let pinnedClientId = null;
      if (!clientId) {
        pinnedClientId = await this.findClientForUser(userId);
        if (pinnedClientId) {
          clientId = pinnedClientId;
        } else {
          try {
            clientId = this.clientManager.getDefaultClient();
            this.api.log(`Auto-selected client for link generation: ${clientId}`);
          } catch (error) {
            // Fallback to account manager
            clientId = this.accountManager.getDefaultAccount();
            this.api.log(`Falling back to account manager default: ${clientId}`);
          }
        }
      }

      // Clients with credentials, in rotation order: `firstId` first, full ones last
      const rotation = async (firstId, skipId = null) => {
        try {
          const ids = this.clientManager.getAllClients()
            .filter(client => client.enodeClientId && client.enodeClientSecret)
            .map(client => client.id)
            .filter(id => id !== skipId);
          if (ids.length === 0) return firstId ? [firstId] : [];
          const ordered = firstId ? [firstId, ...ids.filter(id => id !== firstId)] : ids;
          return await this._orderByFreeSeats(ordered);
        } catch (error) {
          this.api.log('Error getting client list, using single client:', error);
          return firstId ? [firstId] : [];
        }
      };

      // A user pinned to the client they already exist on uses only that client, so the car
      // isn't duplicated into another Enode silo. But a full client refuses every new link, even
      // for a user already on it, so on "Connections limit reached" fall back to clients with
      // room. The stale copy left on the full client is removed once the car reconnects.
      const pinned = !!(pinnedClientId || explicitClientId);
      const clientsToTry = pinned ? [clientId] : await rotation(clientId);
      let fellBack = false;

      let lastError = null;

      // Try each client until one succeeds or we run out of clients
      for (let i = 0; i < clientsToTry.length; i++) {
        const currentClientId = clientsToTry[i];
        try {
          this.api.log(`Generating vehicle link using client: ${currentClientId}`);

          const data = await withDeadline(
            this._requestLink(userId, currentClientId),
            this.linkStepDeadlineMs,
            `Link request on ${currentClientId}`
          );
          if (!data.linkUrl) {
            throw new Error('Link URL missing from response');
          }

          this.api.log(`Successfully generated vehicle link using client: ${currentClientId}`);
          this._markClientFull(currentClientId, false);
          return data.linkUrl;

        } catch (error) {
          lastError = error;

          // Check if this is a connection limit error
          if (error.message && error.message.includes('Connections limit reached')) {
            this.api.log(`Client ${currentClientId} has reached connection limit, trying next client...`);
            this._markClientFull(currentClientId, true);
            if (pinned && !fellBack) {
              fellBack = true;
              clientsToTry.push(...await rotation(null, currentClientId));
              this.api.log(`User ${userId} is on a full client; linking through a client with room instead`);
            }
            continue; // Try next client
          } else {
            // For other errors, also try next client but log the error
            this.api.log(`Error with client ${currentClientId}: ${error.message}, trying next client...`);
            continue;
          }
        }
      }

      // If we get here, all clients failed
      this.api.error('All clients failed to generate vehicle link. Last error:', lastError);
      throw new Error(`Failed to generate vehicle link with all available clients: ${lastError?.message || 'Unknown error'}`);

    } catch (error) {
      this.api.error('Failed to generate vehicle link:', error);
      throw new Error(`Failed to generate vehicle link: ${error.message}`);
    }
  }

  /**
   * Drop the cached vehicle lists so the next getVehicles call sees newly linked cars.
   * Other cached data (vehicle state, user lookups) is kept.
   */
  clearVehicleListCache() {
    for (const client of this.clientManager.getAllClients()) {
      this.requestCache.clear(`vehicles_${client.id}`);
    }
    for (const accountId of [this.accountManager.ACCOUNT_1, this.accountManager.ACCOUNT_2]) {
      if (accountId) this.requestCache.clear(`vehicles_${accountId}`);
    }
  }

  /**
   * Get all vehicles for the authenticated user
   * @param {string} clientId - Optional client ID to use
   * @param {boolean} getAllClients - Whether to get vehicles from all clients
   * @param {boolean} skipFilter - Whether to skip security filtering (admin use only)
   * @returns {Promise<Array>} List of vehicles
   */
  async getVehicles(clientId = null, getAllClients = true, skipFilter = false) {
    try {
      // If getAllClients is true, we'll fetch vehicles from all clients and merge them
      if (getAllClients) {
        let allVehicles = [];
        let attempted = 0;
        let failures = 0;
        let lastFailure = null;
        let result = null;

        try {
          // Try using ClientManager first
          const clients = this.clientManager.getAllClients();

          if (clients.length === 0) {
            this.api.log('No clients found in ClientManager, falling back to AccountManager');
            // Fallback to AccountManager
            return this._getVehiclesUsingAccountManager(skipFilter);
          }

          this.api.log(`Found ${clients.length} clients in registry`);

          // Get vehicles from each client
          for (const client of clients) {
            try {
              // Validate client has required credentials before attempting to fetch
              if (!client.enodeClientId || !client.enodeClientSecret) {
                this.api.log(`Skipping client ${client.id}: Missing credentials`);
                continue;
              }

              attempted++;
              const clientVehicles = await this._getVehiclesForClient(client.id);
              allVehicles = [...allVehicles, ...clientVehicles];
              this.api.log(`Added ${clientVehicles.length} vehicles from client ${client.id}`);
            } catch (error) {
              failures++;
              lastFailure = error;
              this.api.error(`Error fetching vehicles from client ${client.id}:`, error.message);
              // Continue with next client instead of failing entirely
            }
          }

          // If no client could be reached, this is an outage, not "no cars"
          if (attempted === 0) {
            result = { outage: new Error('Missing Enode API credentials') };
          } else if (failures === attempted) {
            result = { outage: lastFailure };
          }

          // Filter to this user's vehicles BEFORE de-duplicating, so another user's newer copy
          // of the same car can never replace this user's own copy
          const visible = skipFilter ? allVehicles : await this._filterVehicles(allVehicles);
          const uniqueVehicles = await this._dedupeByVin(visible);

          // Remember which client hosts each of the user's vehicles (by id and VIN): control
          // commands must use that client's token
          if (!skipFilter) {
            for (const vehicle of uniqueVehicles) {
              try {
                if (vehicle.id) this.clientManager.setVehicleClient(vehicle.id, vehicle._clientId);
                if (vehicle.information?.vin) this.clientManager.setVehicleClient(vehicle.information.vin, vehicle._clientId);
              } catch (error) {
                this.api.error(`Error associating vehicle ${vehicle.id} with its client:`, error.message);
              }
            }
          }

          if (!result) {
            result = { vehicles: uniqueVehicles };
          }
        } catch (clientError) {
          this.api.error('Error using ClientManager, falling back to AccountManager:', clientError);
          // Fallback to AccountManager
          return this._getVehiclesUsingAccountManager(skipFilter);
        }

        if (result.outage) {
          throw new Error(`Enode is unreachable: ${result.outage.message}`);
        }
        return result.vehicles;
      } else {
        // Get vehicles from a specific client
        const clientVehicles = await this._getVehiclesForClient(clientId);

        if (skipFilter) {
          return clientVehicles;
        }
        return await this._filterVehicles(clientVehicles);
      }
    } catch (error) {
      this.api.error('Failed to fetch vehicles:', error);
      throw new Error(`Failed to fetch vehicles: ${error.message}`);
    }
  }

  /**
   * One vehicle per VIN: this user's copy first, then the most recently seen. Among this
   * user's copies the one under the stable user id wins over a legacy one: new links are
   * always made under the stable id, and a fresh link may have no lastSeen yet. A reachable
   * copy wins over an unreachable one: XPENG keeps only the newest link working.
   * @param {Array} vehicles
   * @returns {Promise<Array>}
   * @private
   */
  async _dedupeByVin(vehicles) {
    const candidates = await getUserIdCandidates(this.api);
    // Lower is better: 0 for the stable id, 1 for the legacy id, Infinity for other users
    const rank = (vehicle) => {
      const index = candidates.findIndex(id => id === vehicle.userId || id === vehicle.user?.id);
      return index === -1 ? Infinity : index;
    };

    const byVin = new Map();
    const withoutVin = [];
    for (const vehicle of vehicles) {
      const vin = vehicle.information?.vin;
      if (!vin) {
        withoutVin.push(vehicle);
        continue;
      }
      const existing = byVin.get(vin);
      const reachable = (v) => (v.isReachable === false ? 0 : 1);
      const better = !existing
        || rank(vehicle) < rank(existing)
        || (rank(vehicle) === rank(existing) && reachable(vehicle) > reachable(existing))
        || (rank(vehicle) === rank(existing) && reachable(vehicle) === reachable(existing)
          && (vehicle.lastSeen || '') > (existing.lastSeen || ''));
      if (better) byVin.set(vin, vehicle);
    }
    return [...byVin.values(), ...withoutVin];
  }

  /**
   * Get vehicles using the AccountManager (legacy method)
   * @param {boolean} skipFilter - Whether to skip security filtering
   * @returns {Promise<Array>} List of vehicles
   * @private
   */
  async _getVehiclesUsingAccountManager(skipFilter = false) {
    const status = this.accountManager.checkAccountsStatus();
    const accounts = [
      ...(status.primaryConfigured ? [this.accountManager.ACCOUNT_1] : []),
      ...(status.secondaryConfigured ? [this.accountManager.ACCOUNT_2] : [])
    ];
    if (!accounts.length) throw new Error('Missing Enode API credentials');
    const vehicles = [];
    let successes = 0;
    let lastError;
    for (const accountId of accounts) {
      try {
        vehicles.push(...await this._getVehiclesForClient(accountId));
        successes++;
      } catch (error) {
        lastError = error;
        this.api.error(`Error fetching vehicles from ${accountId}:`, error.message);
      }
    }
    if (!successes) throw lastError;
    const visible = skipFilter ? vehicles : await this._filterVehicles(vehicles);
    return this._dedupeByVin(visible);
  }

  /**
   * Get vehicles for a specific client
   * @param {string} clientId - The client ID to use
   * @returns {Promise<Array>} List of vehicles
   * @private
   */
  async _getVehiclesForClient(clientId) {
    try {
      const cacheKey = `vehicles_${clientId}`;
      const cachedData = this.requestCache.get(cacheKey);
      if (cachedData) {
        return cachedData;
      }

      // Get token for the specified client
      const accessToken = await this.getAccessToken(null, clientId);

      // Follow Enode's cursor pagination so vehicles beyond the first page are included
      const vehicles = [];
      let after = null;
      const cursors = new Set();
      for (let page = 0; page < MAX_VEHICLE_PAGES; page++) {
        const query = `pageSize=${VEHICLE_PAGE_SIZE}${after ? `&after=${encodeURIComponent(after)}` : ''}`;
        const response = await this.makeRequest(
          `${this.apiBaseUrl}/vehicles?${query}`,
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
              'Accept': 'application/json'
            },
          }
        );

        const responseData = await response.json();
        if (!responseData.data || !Array.isArray(responseData.data)) {
          this.api.error('Invalid response format from Enode /vehicles');
          throw new Error('Invalid response format from Enode API');
        }
        vehicles.push(...responseData.data);

        after = responseData.pagination && responseData.pagination.after;
        if (!after) break;
        if (cursors.has(after)) throw new Error('Enode vehicle pagination repeated a cursor');
        cursors.add(after);
      }
      if (after) throw new Error('Enode vehicle pagination exceeded the page limit');
      const responseData = { data: vehicles };

      // Store the client ID with each vehicle for later reference
      responseData.data.forEach(vehicle => {
        vehicle._clientId = clientId;
        // For backward compatibility
        vehicle._accountId = clientId;
      });

      // Cache the response with 1-minute TTL
      this.requestCache.set(cacheKey, responseData.data, 60000);

      return responseData.data;
    } catch (error) {
      // Check if this is an authentication error (401)
      if (error.message && (error.message.includes('401') || error.message.includes('invalid_client'))) {
        this.api.error(`Authentication failed for client ${clientId}: Invalid or expired credentials. This client will be skipped.`);
        // Let the caller distinguish authentication failure from a successful empty list.
        throw error;
      }

      // A malformed response from one client shouldn't hide the others
      if (error.message && error.message.includes('Invalid response format')) {
        this.api.error(`Failed to fetch vehicles for client ${clientId}:`, error.message);
        throw error;
      }

      // Network errors, timeouts and 5xx: let the caller tell an outage apart from "no cars"
      throw error;
    }
  }

  /**
   * Filter vehicles based on security rules
   * @param {Array} vehicles - List of vehicles to filter
   * @returns {Promise<Array>} Filtered list of vehicles
   * @private
   */
  async _filterVehicles(vehicles) {
    try {
      // Get authorized VINs from settings
      const authorizedVins = this.api.settings.get('authorized_vins') || [];
      this.api.log(`Found ${authorizedVins.length} authorized VINs in settings`);

      // Get all existing devices to find their VINs (as a backup)
      const existingVins = [];

      // Try to get devices from the driver
      if (this.api.drivers) {
        try {
          const driver = this.api.drivers.getDriver('cars');
          if (driver) {
            const devices = await driver.getDevices();
            if (devices && devices.length > 0) {
              // Extract VINs from existing devices
              devices.forEach(device => {
                const deviceData = device.getData();
                if (deviceData && deviceData.vin) {
                  existingVins.push(deviceData.vin);
                }
              });
            }
          }
        } catch (driverError) {
          this.api.error('Error getting devices from driver:', driverError);
        }
      }

      // Combine authorized VINs and existing VINs for the most comprehensive list
      const allAuthorizedVins = [...new Set([...authorizedVins, ...existingVins])];

      // Include newly linked cars even when this Homey already knows another VIN.
      const userIdCandidates = await getUserIdCandidates(this.api);
      const owned = vehicle => userIdCandidates.includes(vehicle.userId)
        || (vehicle.user && userIdCandidates.includes(vehicle.user.id));
      const ownedVins = new Set(vehicles.filter(owned).map(vehicle => vehicle.information?.vin).filter(Boolean));
      const visible = vehicles.filter(vehicle => owned(vehicle)
        || (allAuthorizedVins.includes(vehicle.information?.vin)
          && !ownedVins.has(vehicle.information?.vin)));

      let changed = false;
      for (const vehicle of visible.filter(owned)) {
        const vin = vehicle.information?.vin;
        if (vin && !authorizedVins.includes(vin)) {
          authorizedVins.push(vin);
          changed = true;
        }
      }
      if (changed) this.api.settings.set('authorized_vins', authorizedVins);
      return visible;
    } catch (filterError) {
      this.api.error('Error filtering vehicles:', filterError);
      // For security, always return empty array on error
      return [];
    }
  }

  /**
   * Get data for a specific vehicle
   * @param {string} vehicleId - The vehicle ID
   * @param {string} accountId - Optional explicit account ID to use
   * @returns {Promise<Object>} Vehicle data
   */
  async getVehicleData(vehicleId, accountId = null) {
    try {
      const cacheKey = `vehicle_${vehicleId}`;
      const cachedData = this.requestCache.get(cacheKey);
      if (cachedData) {
        return cachedData;
      }

      // If no account ID is provided, try to determine which account this vehicle belongs to
      if (!accountId) {
        // First check if we have a VIN-to-account mapping
        const vehicles = await this.getVehicles();
        const vehicle = vehicles.find(v => v.id === vehicleId);

        if (vehicle && vehicle._accountId) {
          accountId = vehicle._accountId;
          this.api.log(`Using account ${accountId} for vehicle ${vehicleId} based on vehicle list`);
        } else if (vehicle && vehicle.information && vehicle.information.vin) {
          // If we have the VIN, check if it's mapped to an account
          const vin = vehicle.information.vin;
          accountId = this.accountManager.getVehicleAccount(vin);
          this.api.log(`Using account ${accountId} for vehicle ${vehicleId} (VIN: ${vin}) based on mapping`);
        }
      }

      // Get token for the appropriate account
      const accessToken = await this.getAccessToken(vehicleId, accountId);

      const response = await this.makeRequest(
        `${this.apiBaseUrl}/vehicles/${vehicleId}`,
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            'Accept': 'application/json'
          },
        }
      );

      const responseData = await response.json();

      // For individual vehicle data, the response is not wrapped in a data field
      const data = responseData.data || responseData;

      if (!data || !data.id) {
        this.api.error('Invalid vehicle data format:', responseData);
        throw new Error('Invalid vehicle data format from Enode API');
      }

      data._clientId = accountId || this.clientManager.getVehicleClient(vehicleId);
      data._accountId = data._clientId;
      this.requestCache.set(cacheKey, data);
      return data;
    } catch (error) {
      this.api.error(`Failed to get vehicle data for ${vehicleId}:`, error.message);
      throw new Error(`Failed to get vehicle data: ${error.message}`);
    }
  }

  /**
   * Get the status of a vehicle action
   * @param {string} actionId - The action ID
   * @param {string} vehicleId - Optional vehicle ID to determine which account to use
   * @returns {Promise<Object>} Action status
   */
  async getActionStatus(actionId, vehicleId = null, accountId = null) {
    try {
      // Get token for the resolved client; an action lives on the same client that issued it,
      // so polling it on the default client would 404 even after a successful command.
      const accessToken = await this.getAccessToken(vehicleId, accountId);

      const response = await this.makeRequest(
        `${this.apiBaseUrl}/vehicles/actions/${actionId}`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            'Accept': 'application/json'
          }
        }
      );

      const responseData = await response.json();
      const data = responseData.data || responseData;

      this.api.log(`Action status for ${actionId}:`, data);
      return data;
    } catch (error) {
      this.api.error(`Failed to get action status for ${actionId}:`, error.message);
      throw new Error(`Failed to get action status: ${error.message}`);
    }
  }

  /**
   * Wait for an action to complete
   * @param {string} actionId - The action ID
   * @param {number} pollIntervalMs - Polling interval in milliseconds
   * @param {number} maxAttempts - Maximum number of polling attempts (default: 2 minutes)
   * @param {string} [accountId] - client that issued the action
   * @param {string} [vehicleId] - vehicle the action belongs to, used to resolve the client
   * @returns {Promise<Object>} Final action status
   */
  async waitForAction(actionId, pollIntervalMs = 2000, maxAttempts = 60, accountId = null, vehicleId = null) {
    let attempts = 0;
    const maxWaitTimeMs = maxAttempts * pollIntervalMs;

    while (attempts < maxAttempts) {
      attempts++;
      const status = await this.getActionStatus(actionId, vehicleId, accountId);

      switch (status.state) {
        case 'CONFIRMED':
          return status;
        case 'FAILED': {
          const reason = status.failureReason;
          const text = reason && typeof reason === 'object'
            ? reason.detail || reason.type || 'Unknown reason'
            : reason || 'Unknown reason';
          throw new Error(`Action failed: ${text}`);
        }
        case 'CANCELLED':
          throw new Error('Action was cancelled');
        case 'PENDING':
          if (attempts < maxAttempts) {
            await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
          }
          break;
        default:
          throw new Error(`Unknown action state: ${status.state}`);
      }
    }

    throw new Error(`Action timeout: the vehicle did not confirm within ${maxWaitTimeMs / 1000} seconds`);
  }

  /**
   * Refresh vehicle data from the vehicle
   * @param {string} vehicleId - The vehicle ID
   * @param {number} waitMs - Time to wait after refresh before fetching data
   * @returns {Promise<Object>} Updated vehicle data
   */
  async refreshVehicleData(vehicleId, waitMs = 2000, accountId = null) {
    try {
      // A manual refresh must still read the API when waking is rate-limited.
      this.requestCache.clear(`vehicle_${vehicleId}`);
      // Limits live in a dedicated map: the request cache expires entries after 60s,
      // which used to reset the limits and let every poll wake the car
      const now = Date.now();
      let state = this.refreshState.get(vehicleId);
      if (!state || now - state.windowStart > REFRESH_WINDOW_MS) {
        state = { last: state ? state.last : 0, count: 0, windowStart: now };
        this.refreshState.set(vehicleId, state);
      }

      const tooSoon = state.last && now - state.last < REFRESH_MIN_INTERVAL_MS;
      if (state.count >= REFRESH_MAX_PER_WINDOW || tooSoon) {
        const reason = tooSoon ? 'minimum interval not met' : 'hourly limit reached';
        this.api.log(`Skipping refresh-hint for vehicle ${vehicleId}: ${reason} (count ${state.count})`);
        return await this.getVehicleData(vehicleId, accountId);
      }

      // Get token for the appropriate account
      const accessToken = await this.getAccessToken(vehicleId, accountId);

      try {
        await this.makeRequest(
          `${this.apiBaseUrl}/vehicles/${vehicleId}/refresh-hint`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
              'Accept': 'application/json'
            }
          }
        );
        this.api.log(`Requested data refresh for vehicle ${vehicleId}`);

        // Update counters only on successful refresh
        state.last = now;
        state.count += 1;

        // Wait for the refresh if requested
        if (waitMs > 0) {
          await new Promise(resolve => setTimeout(resolve, waitMs));
        }

        // Clear our cache to force fresh data fetch
        this.requestCache.clear(`vehicle_${vehicleId}`);

        // Get fresh data
        const freshData = await this.getVehicleData(vehicleId, accountId);
        return freshData;
      } catch (error) {
        if (error.status === 429) {
          this.api.log(`Rate limit hit for vehicle ${vehicleId}, using cached data`);
          // Block further attempts for the rest of this window
          state.count = REFRESH_MAX_PER_WINDOW;
          return await this.getVehicleData(vehicleId, accountId);
        }
        throw error;
      }
    } catch (error) {
      // Non-blocking error, just log it
      this.api.error(`Failed to refresh vehicle data: ${error.message}`);
      return null;
    }
  }

  /**
   * Common method to handle charging operations
   * @param {string} vehicleId - The vehicle ID
   * @param {string} action - The charging action (START or STOP)
   * @returns {Promise<Object>} Action result
   */
  async controlCharging(vehicleId, action, accountId = null) {
    if (action !== 'START' && action !== 'STOP') {
      throw new Error(`Invalid charging action: ${action}`);
    }

    try {
      // Resolve which Enode client actually hosts this vehicle. Control commands MUST use that
      // client's token; otherwise Enode rejects them and the device behaves "read only".
      // (Reads work because they fan out across all clients, but a command targets one client.)
      if (!accountId) {
        try {
          const vehicles = await this.getVehicles();
          const match = vehicles.find(v => v.id === vehicleId);
          accountId = match?._accountId || match?._clientId || null;
          if (accountId) {
            this.api.log(`Resolved client ${accountId} for charging control of vehicle ${vehicleId}`);
          } else {
            this.api.log(`Could not resolve a specific client for vehicle ${vehicleId}; using default`);
          }
        } catch (resolveError) {
          this.api.error(`Error resolving client for vehicle ${vehicleId}: ${resolveError.message}`);
        }
      }

      // Verify vehicle exists and get current state in one operation
      let vehicleData;
      try {
        this.requestCache.clear(`vehicle_${vehicleId}`);
        vehicleData = await this.getVehicleData(vehicleId, accountId);
        if (!vehicleData) {
          throw new Error('Vehicle data not available');
        }
      } catch (dataError) {
        // Attempt to verify vehicle exists
        const vehicles = await this.getVehicles();
        const vehicle = vehicles.find(v => v.id === vehicleId);

        if (!vehicle) {
          this.api.error(`Vehicle ${vehicleId} not found in user's account. Available vehicles:`,
            vehicles.map(v => ({ id: v.id, name: v.name }))
          );
          throw new Error('Vehicle not found in user\'s account');
        }

        // Adopt the client from the matched vehicle if we still don't have one.
        if (!accountId) {
          accountId = vehicle._accountId || vehicle._clientId || null;
        }

        // Try refresh as last resort
        vehicleData = await this.refreshVehicleData(vehicleId, 2000, accountId);
        if (!vehicleData) {
          throw new Error('Vehicle data unavailable after refresh attempt');
        }
      }

      // Validate vehicle state for the requested charging action
      const chargeState = vehicleData.chargeState || {};
      const lastUpdated = Date.parse(chargeState.lastUpdated);
      const stateAge = Date.now() - lastUpdated;
      const freshState = Number.isFinite(stateAge) && stateAge >= 0 && stateAge <= 60000;

      // A Stop request must reach Enode: telemetry can lag the real car even after a
      // successful read. Do not report success until the command is confirmed.
      if (action === 'START' && freshState && chargeState.isPluggedIn === false) {
        this.api.error(`Vehicle ${vehicleId} not plugged in. Charge state:`, chargeState);
        throw new Error('Vehicle is not plugged in');
      }

      if (action === 'START' && freshState) {
        const limit = typeof chargeState.chargeLimit === 'number' ? chargeState.chargeLimit : 100;
        if (chargeState.isFullyCharged || chargeState.batteryLevel >= limit) {
          throw new Error(`Battery is already full (at the ${limit}% charge limit)`);
        }
      }

      // Get token for the resolved client (falls back to default only if unresolved)
      const accessToken = await this.getAccessToken(vehicleId, accountId);

      // Log the API request details
      this.api.log(`Sending charging ${action.toLowerCase()} request:`, {
        vehicleId,
        accountId: accountId || 'default',
        endpoint: `/vehicles/${vehicleId}/charging`,
        method: 'POST',
        action
      });

      const response = await this.makeRequest(
        `${this.apiBaseUrl}/vehicles/${vehicleId}/charging`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            'Accept': 'application/json'
          },
          body: JSON.stringify({ action })
        }
      );

      const responseData = await response.json();
      const data = responseData.data || responseData;

      // Invalidate vehicle data cache after state change
      this.requestCache.clear(`vehicle_${vehicleId}`);

      // Log successful charge command
      this.api.log(`Successfully sent ${action.toLowerCase()} charging command for vehicle ${vehicleId}:`, data);

      // Wait for the action to complete (poll on the same client that issued the command)
      const finalStatus = await this.waitForAction(data.id, undefined, undefined, accountId, vehicleId);
      this.api.log(`Charging action completed for vehicle ${vehicleId}:`, finalStatus);

      return finalStatus;
    } catch (error) {
      // Log the detailed error
      this.api.error(`Failed to ${action.toLowerCase()} charging for vehicle ${vehicleId}:`, error.message);
      throw new Error(`Failed to ${action.toLowerCase()} charging: ${error.message}`);
    }
  }

  /**
   * Start charging a vehicle
   * @param {string} vehicleId - The vehicle ID
   * @returns {Promise<Object>} Action result
   */
  async startCharging(vehicleId, accountId = null) {
    return this.controlCharging(vehicleId, 'START', accountId);
  }

  /**
   * Stop charging a vehicle
   * @param {string} vehicleId - The vehicle ID
   * @returns {Promise<Object>} Action result
   */
  async stopCharging(vehicleId, accountId = null) {
    return this.controlCharging(vehicleId, 'STOP', accountId);
  }
  /**
   * Disconnect/unlink a user from Enode
   * @param {string} userId - The user ID to disconnect
   * @param {string} [clientId] - Optional client ID to use
   * @returns {Promise<boolean>} Success status
   */
  async disconnectUser(userId, clientId = null) {
    if (!userId) {
      throw new Error('User ID is required for disconnection');
    }

    try {
      this.api.log(`Disconnecting user ${userId} from Enode...`);

      // Get token for the specified client or default client
      const accessToken = await this.getAccessToken(null, clientId);

      await this.makeRequest(
        `${this.apiBaseUrl}/users/${userId}`,
        {
          method: 'DELETE',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Accept': 'application/json'
          }
        }
      );

      this.api.log(`User ${userId} successfully disconnected from Enode`);
      return true;
    } catch (error) {
      this.api.error(`Failed to disconnect user ${userId}:`, error.message);
      throw new Error(`Failed to disconnect user: ${error.message}`);
    }
  }
}

module.exports = EnodeAPI;
