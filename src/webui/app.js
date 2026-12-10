/**
 * ApiaryGuard WebUI - JavaScript Application
 * Komunikacja z APIARY_COLLECTOR przez HTTP API JSON
 * 
 * Wszystkie żądania przechodzą przez ten sam origin i src/webui/api.php.
 * PHP proxy odpowiada za komunikację z kolektorem oraz politykę dostępu.
 */

// ============================================================================
// KONFIGURACJA
// ============================================================================
const CONFIG = {
    // Same-origin PHP proxy; never connect the browser directly to collector port 8080.
    apiBaseUrl: '',
    refreshInterval: 10000, // 10 sekund
    maxRetries: 3,
    hiveFreshnessSeconds: 60,
    endpoints: {
        status: 'api.php?endpoint=status',
        hives: 'api.php?endpoint=hives',
        health: 'api.php?endpoint=health',
        sensors: 'api.php?endpoint=sensors',
        effectors: 'api.php?endpoint=effectors',
        history: 'api.php?endpoint=history',
        logs: 'api.php?endpoint=logs',
        config: 'api.php?endpoint=config'
    },
    // Domyślne ustawienia (nadpisane przez loadConfig())
    settings: {
        refreshInterval: 10,
        alertThreshold: 35,
        language: 'pl',
        temperatureUnit: 'C',
        humidityUnit: '%',
        weightUnit: 'kg',
        dateFormat: 'DD.MM.YYYY',
        timeFormat: '24h',
        theme: 'light',
        showCharts: true,
        enableNotifications: true,
        emailNotifications: false,
        pushNotifications: false,
        tempMinAlert: 10,
        tempMaxAlert: 35,
        humidityMinAlert: 40,
        humidityMaxAlert: 70
    },
    debug: false // Zmień na true, aby włączyć logowanie w produkcji
};

// Stan aplikacji (encapsulated)
const AppState = {
    hives: [],
    hiveSnapshotAvailable: false,
    openedHiveDetailsId: null,
    hiveDetailsOpener: null,
    hiveSnapshotReadFailed: false,
    hiveSnapshotNoUsableRecords: false,
    hiveSnapshotPartial: false,
    sensors: [],
    effectors: [],
    logs: [],
    settings: {
        refreshInterval: 10,
        alertThreshold: 35
    },
    isConnected: false,
    lastHiveSnapshotReadAt: null,
    isLoading: true,
    isRefreshing: false, // Blokada race condition przy odświeżaniu
    retryCount: 0
};

// ============================================================================
// NARZĘDZIA POMOCNICZE
// ============================================================================

/**
 * Bezpieczne escapowanie danych przed wstawieniem do HTML (ochrona XSS)
 */
function escapeHtml(text) {
    if (typeof text !== 'string') return text;
    const map = {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#039;'
    };
    return text.replace(/[&<>"']/g, m => map[m]);
}

/**
 * Logowanie z poziomami (wyłączalne w produkcji, z ochroną przed rekurencją)
 */
let isLogging = false;

function logMessage(level, message, data = null) {
    if (!CONFIG.debug && level === 'debug') return;
    if (isLogging) return; // Zapobieganie rekurencji
    
    isLogging = true;
    try {
        const timestamp = new Date().toISOString();
        const prefix = `[${timestamp}] [${level.toUpperCase()}]`;
        
        const consoleMethod = level === 'error' ? 'error' : 
                             level === 'warn' ? 'warn' : 'log';
        
        if (data) {
            console[consoleMethod](prefix, message, data);
        } else {
            console[consoleMethod](prefix, message);
        }
    } finally {
        isLogging = false;
    }
}

/**
 * Opóźnienie (promise)
 */
function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// ============================================================================
// INICJALIZACJA
// ============================================================================
document.addEventListener('DOMContentLoaded', function() {
    loadLocalPreferences(); // Preferencje przeglądarki są lokalne, nie backendowe
    initTabs();
    initSettings();
    initModals(); // Inicjalizacja modali i formularzy
    loadDemoData(); // Czyści widok; dane demonstracyjne nie są ładowane automatycznie
    startAutoRefresh();
    refreshAllData();
});

// ============================================================================
// ŁADOWANIE KONFIGURACJI Z BACKENDU
// ============================================================================
function loadLocalPreferences() {
    try {
        const stored = localStorage.getItem('apiaryguard.settings');
        if (stored) {
            const parsed = JSON.parse(stored);
            if (parsed && typeof parsed === 'object') {
                const { alertThreshold, ...preferences } = parsed;
                Object.assign(CONFIG.settings, preferences);
                if (Number.isFinite(alertThreshold)) {
                    CONFIG.settings.alertThreshold = alertThreshold;
                }
                const seconds = Number(CONFIG.settings.refreshInterval);
                if (Number.isFinite(seconds)) {
                    CONFIG.refreshInterval = Math.min(300, Math.max(5, seconds)) * 1000;
                }
            }
        }
    } catch (error) {
        logMessage('warn', 'Nie udało się odczytać lokalnych ustawień', error.message);
    }
}
function initTabs() {
    const tabs = document.querySelectorAll('.nav-tab');
    if (!tabs || tabs.length === 0) return; // Guard clause - check if elements exist
    
    tabs.forEach(tab => {
        tab.addEventListener('click', function() {
            const tabId = this.getAttribute('data-tab');
            const tabElement = tabId ? document.getElementById(tabId) : null;
            const tabContents = Array.from(document.querySelectorAll('.tab-content'));
            // Leave the selected panel intact if a control lost its target.
            if (!tabElement || !tabContents.includes(tabElement) ||
                this.getAttribute('aria-controls') !== tabId) return;

            // Usuń active ze wszystkich
            tabs.forEach(t => {
                t.classList.remove('active');
                t.removeAttribute('aria-current');
            });
            tabContents.forEach(c => c.classList.remove('active'));
            
            // Dodaj active do klikniętej
            this.classList.add('active');
            this.setAttribute('aria-current', 'true');
            tabElement.classList.add('active');
            
            // Odśwież dane w zależności od zakładki
            if (tabId === 'history') {
                loadHistoryData();
            } else if (tabId === 'logs') {
                loadLogs();
            }
        });
    });
}

// ============================================================================
// POŁĄCZENIE Z APIARY_COLLECTOR
// ============================================================================
let collectorCheckInFlight = null;

function checkCollectorConnection() {
    // The Settings button and automatic refresh share the active /health check.
    if (collectorCheckInFlight === null) {
        collectorCheckInFlight = performCollectorCheck().finally(() => {
            collectorCheckInFlight = null;
        });
    }
    return collectorCheckInFlight;
}

async function performCollectorCheck() {
    const statusEl = document.getElementById('collectorStatus');
    const progressEl = document.getElementById('connectionProgress');
    
    // Ten panel opisuje /health. Nagłówek opisuje niezależny odczyt danych uli.
    if (!statusEl || !progressEl) {
        logMessage("warn", 'Brak elementów panelu stanu kolektora');
        return false;
    }
    
    let failureLabel = 'Brak połączenia z kolektorem';
    try {
        progressEl.style.width = '50%';
        
        const response = await fetch(`${CONFIG.apiBaseUrl}${CONFIG.endpoints.health}`, {
            method: 'GET',
            headers: { 'Accept': 'application/json' },
            signal: AbortSignal.timeout(5000)
        });
        
        failureLabel = response.ok
            ? 'API odpowiedziało, ale nie udało się odczytać stanu kolektora'
            : 'Usługa API jest niedostępna';
        const data = response.ok ? await response.json() : null;
        const hasHealthObject = data !== null && typeof data === 'object' && !Array.isArray(data);
        const collectorConnected = hasHealthObject && data.collector === 'connected' && data.mode === 'live';

        if (collectorConnected) {
            const label = '✅ Połączono z kolektorem';
            if (statusEl.textContent !== label) statusEl.textContent = label;
            statusEl.style.color = '#28a745';
            progressEl.style.width = '100%';
            return true;
        }

        if (response.ok && hasHealthObject) {
            failureLabel = data.collector === 'disconnected'
                ? 'API działa, kolektor jest odłączony'
                : 'API odpowiada, połączenie z kolektorem niepotwierdzone';
        }
    } catch (error) {
        const reason = typeof error?.message === 'string' && error.message.trim()
            ? error.message : 'Brak szczegółów błędu';
        logMessage("warn", 'Błąd sprawdzania stanu kolektora:', reason);
    }
    
    // Brak połączenia nie uruchamia automatycznie danych demonstracyjnych.
    const label = `⚠️ ${failureLabel}`;
    if (statusEl.textContent !== label) statusEl.textContent = label;
    statusEl.style.color = '#fd7e14';
    progressEl.style.width = '30%';
    return false;
}

function updateConnectionStatus(connected) {
    // Open details are a fixed snapshot. Do not remake the modal or steal focus.
    const notice = document.getElementById('hiveDetailsReadNotice');
    if (notice) {
        let message;
        if (!connected) {
            message = AppState.hiveSnapshotNoUsableRecords
                ? `${NO_USABLE_HIVE_RECORDS}. Poniżej są odczyty z chwili otwarcia szczegółów.`
                : 'Nie udało się odświeżyć danych uli. Poniżej są odczyty z chwili otwarcia szczegółów.';
        } else if (AppState.openedHiveDetailsId !== null &&
                   !AppState.hives.some(hive => hive.hive_id === AppState.openedHiveDetailsId)) {
            message = AppState.hiveSnapshotPartial
                ? 'Niepełna odpowiedź: brak rekordu tego ula. Poniżej są odczyty z chwili otwarcia.'
                : 'Pełna odpowiedź nie zawiera tego ula. Poniżej są odczyty z chwili otwarcia.';
        } else if (AppState.openedHiveDetailsId !== null && AppState.hiveSnapshotPartial === true) {
            message = 'Niepełna odpowiedź zawiera rekord tego ula. Poniżej są odczyty z chwili otwarcia. Otwórz szczegóły ponownie, aby sprawdzić odebrane dane.';
        } else {
            message = 'Nadeszła nowsza odpowiedź kolektora. Otwórz szczegóły ponownie, aby sprawdzić najnowsze dane.';
        }
        if (notice.textContent !== message) notice.textContent = message;
    }
    const readTimeLabel = document.getElementById('hiveSnapshotReadTime');
    const readDate = document.getElementById('hiveSnapshotReadDate');
    const last = AppState.lastHiveSnapshotReadAt;
    if (readTimeLabel) {
        const label = last === null
            ? 'Nie odebrano jeszcze listy uli nadającej się do odczytu'
            : 'Ostatnia lista uli nadająca się do odczytu:';
        if (readTimeLabel.textContent !== label) readTimeLabel.textContent = label;
    }
    if (readDate) {
        const hide = last === null;
        const previous = readDate.getAttribute('datetime');
        if (readDate.hidden !== hide) readDate.hidden = hide;
        if (hide) {
            if (readDate.textContent !== '') readDate.textContent = '';
            if (previous !== null) readDate.removeAttribute('datetime');
        } else {
            const iso = last.toISOString();
            if (previous !== iso || !readDate.textContent) {
                const formatted = last.toLocaleString('pl-PL');
                if (readDate.textContent !== formatted) readDate.textContent = formatted;
                if (previous !== iso) readDate.setAttribute('datetime', iso);
            }
        }
    }
    const indicator = document.getElementById('connectionStatus');
    const statusText = document.getElementById('statusText');
    
    if (!indicator || !statusText) return; // Guard clause
    
    indicator.classList.toggle('connected', connected);
    indicator.classList.toggle('disconnected', !connected);
    indicator.style.backgroundColor = '';
    const statusMessage = !connected
        ? (AppState.hiveSnapshotNoUsableRecords ? NO_USABLE_HIVE_RECORDS : 'Dane uli niedostępne')
        : AppState.hives.length === 0
            ? 'Kolektor odpowiada: brak uli na liście'
            : AppState.hiveSnapshotPartial
                ? 'Odebrano niepełne dane uli'
                : 'Odebrano dane uli';
    // Avoid re-announcing an unchanged live-region message on every poll.
    if (statusText.textContent !== statusMessage) statusText.textContent = statusMessage;
}

// ============================================================================
// POBIERANIE DANYCH
// ============================================================================
async function fetchHiveData() {
    let noUsableRecords = false;
    try {
        const response = await fetch(`${CONFIG.apiBaseUrl}${CONFIG.endpoints.hives}`, {
            method: 'GET',
            headers: { 'Accept': 'application/json' },
            signal: AbortSignal.timeout(5000)
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}: ${response.statusText}`);

        const payload = await response.json();
        let source;
        if (Array.isArray(payload)) {
            source = payload;
        } else if (payload && typeof payload === 'object' &&
                   payload.hives && typeof payload.hives === 'object' && !Array.isArray(payload.hives)) {
            source = payload.hives;
        } else {
            throw new Error('Nieprawidłowa odpowiedź kolektora: brak mapy hives');
        }

        const toFiniteNumber = value => {
            if (typeof value === 'number') return Number.isFinite(value) ? value : null;
            if (typeof value !== 'string') return null;
            const text = value.trim();
            if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return null;
            const number = Number(text);
            return Number.isFinite(number) ? number : null;
        };

        const isHiveRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
        const arraySource = Array.isArray(source);
        const rows = arraySource ? source : Object.entries(source);
        const normalizeId = value => typeof value === 'string' && value.trim()
            ? value.trim() : Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
        const candidateRows = arraySource ? rows.flatMap(row => {
            if (!isHiveRecord(row)) return [];
            const canonical = normalizeId(row.hive_id);
            const legacy = normalizeId(row.id);
            if (canonical === null && legacy === null) return [];
            return [{ ...row, hive_id: canonical ?? `UL-${legacy}` }];
        }) : rows.flatMap(([id, row]) => {
            const canonical = normalizeId(id);
            return canonical !== null && isHiveRecord(row) ? [[canonical, row]] : [];
        });
        // Both payload shapes share the same identity rules for details and summaries.
        const rowId = row => arraySource ? row.hive_id : row[0];
        const idCounts = new Map();
        for (const row of candidateRows) {
            const id = rowId(row);
            idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
        }
        // No reliable attribution exists when multiple rows share a normalized ID.
        const validRows = candidateRows.filter(row => idCounts.get(rowId(row)) === 1);
        if (rows.length && !validRows.length) {
            noUsableRecords = true;
            throw new Error('Nieprawidłowa odpowiedź kolektora: brak poprawnych rekordów uli');
        }
        if (validRows.length !== rows.length) {
            logMessage("warn", `Pominięto niepoprawne lub niejednoznaczne rekordy uli: ${rows.length - validRows.length}`);
        }

        // Apply the same freshness rule to both response shapes, using one clock reading.
        const observedAt = Date.now() / 1000;
        const isCurrent = (reportedOnline, seconds) => {
            if (reportedOnline !== true || seconds === null) return false;
            const ageSeconds = observedAt - seconds;
            return ageSeconds >= 0 && ageSeconds <= CONFIG.hiveFreshnessSeconds;
        };
        const isUnconfirmed = (reportedOnline, seconds) =>
            typeof reportedOnline !== 'boolean'
            || (reportedOnline === true && (seconds === null || seconds > observedAt));
        if (arraySource) {
            AppState.hives = validRows.map(row => {
                const timestamp = normalizeSampleTimestamp(row.timestamp);
                return {
                    ...row,
                    temperature: toFiniteNumber(row.temperature),
                    humidity: normalizePercentage(toFiniteNumber(row.humidity)),
                    weight: toFiniteNumber(row.weight),
                    battery_level: normalizePercentage(toFiniteNumber(row.battery_level)),
                    voc_idx: toFiniteNumber(row.voc_idx),
                    audio_dominant_freq: toFiniteNumber(row.audio_dominant_freq),
                    swarm_probability: normalizeSwarmProbability(toFiniteNumber(row.swarm_probability)),
                    timestamp,
                    reportedOnline: typeof row.is_online === 'boolean' ? row.is_online : null,
                    is_online: isCurrent(row.is_online, timestamp),
                    connectionUnconfirmed: isUnconfirmed(row.is_online, timestamp)
                };
            });
        } else {
            AppState.hives = validRows.map(([id, hive]) => {
                const lastSeen = normalizeSampleTimestamp(hive.last_seen);
                const online = isCurrent(hive.online, lastSeen);
                return {
                    hive_id: id,
                    temperature: toFiniteNumber(hive.temp),
                    humidity: normalizePercentage(toFiniteNumber(hive.hum)),
                    weight: toFiniteNumber(hive.weight),
                    battery_level: normalizePercentage(toFiniteNumber(hive.bat)),
                    // SGP41 nie mierzy CO2/eCO2; nie prezentuj tej wartości jako pomiaru.
                    co2_eq: null,
                    co2_available: false,
                    voc_idx: toFiniteNumber(hive.voc),
                    motion_detected: hive.motion ?? null,
                    reportedOnline: typeof hive.online === 'boolean' ? hive.online : null,
                    is_online: online,
                    connectionUnconfirmed: isUnconfirmed(hive.online, lastSeen),
                    audio_dominant_freq: toFiniteNumber(hive.audio?.freq),
                    swarm_probability: normalizeSwarmProbability(toFiniteNumber(hive.audio?.swarm_prob)),
                    timestamp: lastSeen
                };
            });
        }
        AppState.hiveSnapshotAvailable = true;
        AppState.hiveSnapshotReadFailed = false;
        AppState.hiveSnapshotNoUsableRecords = false;
        AppState.hiveSnapshotPartial = validRows.length !== rows.length;
        AppState.isConnected = true;
        AppState.lastHiveSnapshotReadAt = new Date();
        updateConnectionStatus(true);
        return AppState.hives;
    } catch (error) {
        const reason = typeof error?.message === 'string' && error.message.trim()
            ? error.message : 'Brak szczegółów błędu';
        logMessage("error", 'Błąd pobierania danych:', reason);
        AppState.isConnected = false;
        AppState.hives = [];
        AppState.hiveSnapshotAvailable = false;
        AppState.hiveSnapshotReadFailed = true;
        AppState.hiveSnapshotNoUsableRecords = noUsableRecords;
        AppState.hiveSnapshotPartial = false;
        updateConnectionStatus(false);
        return AppState.hives;
    }
}

// ============================================================================
// RENDEROWANIE DASHBOARDU
// ============================================================================
function normalizePercentage(value) {
    return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

function normalizeSwarmProbability(value) {
    // Collector contract uses a fraction; invalid samples are unavailable, not clipped.
    return Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

function swarmReading(value) {
    const fraction = normalizeSwarmProbability(value);
    return fraction === null ? null : `${(fraction * 100).toFixed(1)}%`;
}

function co2Reading(available, value) {
    return available === true && Number.isFinite(value) && value > 0
        ? `${value} ppm` : null;
}

function audioReading(value) {
    if (!Number.isFinite(value) || value <= 0) return null;
    return `${value} Hz`;
}

function motionReading(value) {
    if (value === true || value === 1) return 'TAK';
    if (value === false || value === 0) return 'NIE';
    return null;
}

function normalizeSampleTimestamp(value) {
    // Older API responses can serialize Unix seconds as decimal strings.
    const seconds = typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())
        ? Number(value) : value;
    return Number.isFinite(seconds) && seconds > 0 && seconds <= 8640000000000
        ? seconds : null;
}

function formatSampleTimestamp(value, observedAt = Date.now() / 1000) {
    const seconds = normalizeSampleTimestamp(value);
    if (seconds === null) return 'Brak znacznika czasu';
    const display = new Date(seconds * 1000).toLocaleString('pl-PL');
    const ageSeconds = observedAt - seconds;
    if (ageSeconds < 0) return `${display} (znacznik z przyszłości)`;
    if (ageSeconds > CONFIG.hiveFreshnessSeconds) return `${display} (starszy odczyt)`;
    return display;
}

function sampleTimestampMarkup(value, observedAt = Date.now() / 1000) {
    const seconds = normalizeSampleTimestamp(value);
    const label = escapeHtml(formatSampleTimestamp(seconds, observedAt));
    if (seconds === null) return label;
    const iso = new Date(seconds * 1000).toISOString();
    return `<time datetime="${iso}">${label}</time>`;
}

function formatSensorReading(value, decimals) {
    return Number.isFinite(value) ? value.toFixed(decimals) : '--';
}

function isHiveConnectionUnconfirmed(hive, observedAt) {
    const sampleTime = normalizeSampleTimestamp(hive.timestamp);
    // Keep what the collector actually reported separate from age at ingestion.
    if (hive.reportedOnline !== undefined) {
        return typeof hive.reportedOnline !== 'boolean'
            || (hive.reportedOnline === true && (sampleTime === null || sampleTime > observedAt));
    }
    if (hive.connectionUnconfirmed === true || typeof hive.is_online !== 'boolean') return true;
    // A clock correction can move a previously confirmed sample into the future.
    return hive.is_online === true && sampleTime !== null && sampleTime > observedAt;
}

function hiveConnectionStatus(hive, observedAt = Date.now() / 1000) {
    if (isHiveConnectionUnconfirmed(hive, observedAt)) {
        return { className: 'status-warning', label: 'NIEPOTWIERDZONY' };
    }
    // A cached record can age out between the collector read and a later render.
    const sampleTime = normalizeSampleTimestamp(hive.timestamp);
    const expired = sampleTime !== null && observedAt - sampleTime > CONFIG.hiveFreshnessSeconds;
    const reportedOnline = hive.reportedOnline === undefined ? hive.is_online : hive.reportedOnline;
    if (reportedOnline === false) return { className: 'status-offline', label: 'OFFLINE' };
    // An old positive report does not prove that the hive was disconnected.
    if (expired) return { className: 'status-warning', label: 'NIEAKTUALNY ODCZYT' };
    return { className: 'status-online', label: 'ONLINE' };
}

const NO_USABLE_HIVE_RECORDS = 'Nie udało się odczytać żadnego rekordu ula';

function renderDashboard(observedAt = Date.now() / 1000) {
    const hiveCardsContainer = document.getElementById('hiveCards');
    
    if (!hiveCardsContainer) {
        logMessage("warn", 'hiveCardsContainer element not found');
        return;
    }
    
    if (!AppState.hives || AppState.hives.length === 0) {
        const confirmedEmpty = AppState.hiveSnapshotAvailable === true;
        const failed = AppState.hiveSnapshotReadFailed === true;
        const noUsableRecords = AppState.hiveSnapshotNoUsableRecords;
        const title = noUsableRecords ? NO_USABLE_HIVE_RECORDS
            : confirmedEmpty ? 'Brak uli w kolektorze'
            : failed ? 'Brak danych z uli' : 'Oczekiwanie na dane kolektora';
        const hint = noUsableRecords
            ? 'Kolektor zwrócił rekordy, ale żaden nie nadawał się do wyświetlenia.'
            : confirmedEmpty
            ? 'Kolektor odpowiada, ale nie ma na liście żadnego ula.'
            : failed ? 'Sprawdź połączenie z kolektorem i spróbuj odświeżyć dane.'
                : 'Nie zakończono jeszcze pierwszego odczytu.';
        replaceSnapshotMarkup(hiveCardsContainer, `
            <div class="card" style="grid-column: 1/-1; text-align: center; padding: 3rem;">
                <h3 style="color: #666;">${title}</h3>
                <p style="color: #999; margin-top: 1rem;">
                    ${hint}
                </p>
            </div>
        `);
        updateSummaryMetrics(observedAt);
        return;
    }
    
    const partialWarning = AppState.hiveSnapshotPartial === true
        ? '<p class="card" style="grid-column: 1/-1;">Niepełne dane z kolektora. Liczniki i podsumowanie obejmują tylko odczytane ule.</p>'
        : '';
    replaceSnapshotMarkup(hiveCardsContainer, partialWarning + AppState.hives.map(hive => {
        const { className: statusClass, label: statusText } = hiveConnectionStatus(hive, observedAt);
        const safeHiveId = escapeHtml(hive.hive_id || 'UL-' + hive.id);
        const audio = audioReading(hive.audio_dominant_freq);
        const motion = motionReading(hive.motion_detected);
        const motionText = motion ?? '--';
        const swarm = swarmReading(hive.swarm_probability);
        
        const co2 = co2Reading(hive.co2_available, hive.co2_eq);
        const co2Text = co2 ?? 'brak odczytu';
        const hasSensorReadings = hiveHasSensorReadings(hive, co2, motion, audio, swarm);

        return `
            <div class="card">
                <div class="card-header">
                    <h3 class="card-title">🐝 ${safeHiveId}</h3>
                    <span class="card-status ${statusClass}">${statusText}</span>
                </div>
                
                <div class="metric-grid">
                    <div class="metric-item">
                        <div class="metric-value">${formatSensorReading(hive.temperature, 1)}</div>
                        <div class="metric-label">Temperatura</div>
                        <div class="metric-unit">°C</div>
                    </div>
                    <div class="metric-item">
                        <div class="metric-value">${formatSensorReading(normalizePercentage(hive.humidity), 1)}</div>
                        <div class="metric-label">Wilgotność</div>
                        <div class="metric-unit">%RH</div>
                    </div>
                    <div class="metric-item">
                        <div class="metric-value">${formatSensorReading(hive.weight, 3)}</div>
                        <div class="metric-label">Waga</div>
                        <div class="metric-unit">kg</div>
                    </div>
                    <div class="metric-item">
                        <div class="metric-value">${normalizePercentage(hive.battery_level) ?? '--'}</div>
                        <div class="metric-label">Bateria</div>
                        <div class="metric-unit">%</div>
                    </div>
                </div>
                
                <div style="margin-top: 1rem; padding-top: 1rem; border-top: 1px solid var(--border-color);">
                    <div style="display: flex; gap: 0.5rem; flex-wrap: wrap;">
                        ${hive.co2_available === true ? `<span class="sensor-badge badge-co2">CO₂: ${co2Text}</span>` : ''}
                        <span class="sensor-badge badge-audio">VOC: ${Number.isFinite(hive.voc_idx) ? hive.voc_idx : '--'}</span>
                        <span class="sensor-badge badge-radar">Ruch: ${motionText}</span>
                    </div>
                </div>
                
                ${hasSensorReadings ? '' : '<p>Nie ma odczytów sensorów w tym rekordzie ula.</p>'}
                <p style="margin-top: 0.5rem;">
                    <strong>Znacznik rekordu:</strong> ${sampleTimestampMarkup(hive.timestamp, observedAt)}
                </p>

                ${audio !== null || swarm !== null ? `
                <div style="margin-top: 0.5rem; font-size: 0.85rem; color: #666;">
                    ${audio !== null ? `<strong>Audio:</strong> ${audio} | ` : ''}
                    Rojenie: ${swarm ?? '--'}
                </div>
                ` : ''}
                
                <div style="margin-top: 1rem; display: flex; gap: 0.5rem;">
                    <button class="btn btn-primary" aria-label="Szczegóły ula ${safeHiveId}" onclick="viewHiveDetails('${safeHiveId}')" style="flex: 1;">
                        📊 Szczegóły
                    </button>
                    <button class="btn btn-secondary" onclick="toggleEffector('${safeHiveId}')" style="flex: 1;">
                        ⚙️ Efektory
                    </button>
                </div>
            </div>
        `;
    }).join(''));
    
    updateSummaryMetrics(observedAt);
}

function updateSummaryMetrics(observedAt = Date.now() / 1000) {
    const hives = AppState.hives || [];
    
    // Guard clauses for DOM elements
    const totalHivesEl = document.getElementById('totalHives');
    const onlineHivesEl = document.getElementById('onlineHives');
    const avgTempEl = document.getElementById('avgTemp');
    const avgHumidityEl = document.getElementById('avgHumidity');
    const totalWeightEl = document.getElementById('totalWeight');
    const alertsCountEl = document.getElementById('alertsCount');
    
    if (!totalHivesEl || !onlineHivesEl || !avgTempEl || !avgHumidityEl || !totalWeightEl || !alertsCountEl) {
        logMessage("warn", 'Some summary metrics DOM elements not found');
        return;
    }
    
    const readings = field => hives.map(hive => hive[field]).filter(Number.isFinite);
    const temperatures = readings('temperature');
    const humidities = readings('humidity').filter(value => normalizePercentage(value) !== null);
    const weights = readings('weight');
    let totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    if (!Number.isFinite(totalWeight)) {
        // Signed readings can cancel. Only flag the total if it remains out of
        // range after avoiding overflow in the intermediate addition.
        const scale = weights.reduce((maximum, weight) => Math.max(maximum, Math.abs(weight)), 0);
        const scaledTotal = weights.reduce((sum, weight) => sum + weight / scale, 0);
        totalWeight = scaledTotal * scale;
    }
    const weightTotalUnavailable = weights.length > 0 && !Number.isFinite(totalWeight);
    const hasSummaryReadings = temperatures.length + humidities.length + weights.length > 0;
    const sampleCoverage = [
        ['temperatura (średnia i alerty)', temperatures.length],
        ['wilgotność', humidities.length],
        ['waga', weights.length],
    ].filter(([, count]) => hasSummaryReadings && count < hives.length)
        .map(([label, count]) => `${label}: ${count}/${hives.length}`);
    const noCO2Reading = hives.filter(hive =>
        hive.co2_available === true && co2Reading(hive.co2_available, hive.co2_eq) === null
    ).length;
    const noSensorReading = hives.filter(hive => !hiveHasSensorReadings(
        hive, co2Reading(hive.co2_available, hive.co2_eq), motionReading(hive.motion_detected),
        audioReading(hive.audio_dominant_freq), swarmReading(hive.swarm_probability)
    )).length;
    const hasSnapshot = AppState.hiveSnapshotAvailable || hives.length > 0;
    const coverageEl = document.getElementById('summaryCoverage');
    const unknownConnections = hives.filter(hive => isHiveConnectionUnconfirmed(hive, observedAt)).length;
    const exceedsAlertThreshold = value => value > CONFIG.settings.alertThreshold;
    let staleSummaryCount = 0;
    let unconfirmedSummaryTimeCount = 0;
    let staleTempCount = 0;
    let staleTempAlertCount = 0;
    let unconfirmedTempTimeCount = 0;
    let unconfirmedTempAlertCount = 0;
    for (const hive of hives) {
        const temperature = hive.temperature;
        const hasTemperature = Number.isFinite(temperature);
        if (!hasTemperature && normalizePercentage(hive.humidity) === null &&
            !Number.isFinite(hive.weight)) continue;
        const sampleTime = normalizeSampleTimestamp(hive.timestamp);
        if (sampleTime === null || sampleTime > observedAt) {
            unconfirmedSummaryTimeCount++;
            if (hasTemperature) {
                unconfirmedTempTimeCount++;
                if (exceedsAlertThreshold(temperature)) unconfirmedTempAlertCount++;
            }
        } else if (observedAt - sampleTime > CONFIG.hiveFreshnessSeconds) {
            staleSummaryCount++;
            if (hasTemperature) {
                staleTempCount++;
                if (exceedsAlertThreshold(temperature)) staleTempAlertCount++;
            }
        }
    }
    const alerts = temperatures.filter(exceedsAlertThreshold).length;
    // The total includes all received temperatures. Explain the fresh
    // subset when some readings are old or have an unconfirmed timestamp.
    const hasNoncurrentTemperature = staleTempCount + unconfirmedTempTimeCount > 0;
    const freshTempCount = temperatures.length - staleTempCount - unconfirmedTempTimeCount;
    const freshTempAlertCount = alerts - staleTempAlertCount - unconfirmedTempAlertCount;
    const coverageMessage = !hasSnapshot ? (AppState.hiveSnapshotNoUsableRecords
        ? `${NO_USABLE_HIVE_RECORDS}.` : AppState.hiveSnapshotReadFailed
        ? 'Nie odebrano danych do podsumowania.' : 'Oczekiwanie na dane kolektora.') : [
        hives.length === 0 ? 'Kolektor nie zwrócił żadnego ula.' : '',
        AppState.hiveSnapshotPartial === true ? 'Podsumowanie obejmuje tylko odebrane rekordy uli.' : '',
        unknownConnections ? `Ule bez potwierdzonego statusu: ${unknownConnections}.` : '',
        hives.length > 0 && !hasSummaryReadings
            ? 'Brak pomiarów temperatury, wilgotności i wagi w odebranych rekordach.' : '',
        unconfirmedSummaryTimeCount ? `Odczyty bez wiarygodnego czasu w podsumowaniu (liczba uli): ${unconfirmedSummaryTimeCount}.` : '',
        staleSummaryCount ? `Starsze odczyty w podsumowaniu (liczba uli): ${staleSummaryCount}.` : '',
        unconfirmedTempTimeCount ? `Alerty uwzględniają temperatury bez wiarygodnego czasu (liczba uli): ${unconfirmedTempTimeCount}.` : '',
        unconfirmedTempTimeCount ? `Z tych temperatur próg przekracza: ${unconfirmedTempAlertCount} z ${unconfirmedTempTimeCount}.` : '',
        staleTempCount ? `Alerty uwzględniają także starsze odczyty temperatury (liczba uli): ${staleTempCount}.` : '',
        staleTempCount ? `Wśród starszych temperatur próg przekracza: ${staleTempAlertCount} z ${staleTempCount}.` : '',
        hasNoncurrentTemperature ? (freshTempCount
            ? `Wśród aktualnych temperatur próg przekracza: ${freshTempAlertCount} z ${freshTempCount}.`
            : 'Brak odczytów temperatury z aktualnym czasem.') : '',
        noCO2Reading ? `Potwierdzony czujnik CO₂ bez odczytu (liczba uli): ${noCO2Reading}.` : '',
        noSensorReading > 0
            ? `Bez odczytów sensorów: ${noSensorReading} z ${hives.length} odebranych uli.` : '',
        weightTotalUnavailable ? 'Łączna waga poza zakresem obliczeń.' : '',
        sampleCoverage.length ? `Pomiary w odebranych rekordach: ${sampleCoverage.join('; ')}.` : '',
    ].filter(Boolean).join(' ');
    if (coverageEl && coverageEl.textContent !== coverageMessage) {
        coverageEl.textContent = coverageMessage;
    }
    const setMetric = (element, value) => {
        if (element.textContent !== String(value)) element.textContent = value;
    };
    setMetric(totalHivesEl, hasSnapshot ? hives.length : '--');
    setMetric(onlineHivesEl, hasSnapshot
        ? hives.filter(h => hiveConnectionStatus(h, observedAt).className === 'status-online').length
        : '--');

    const sum = values => values.reduce((total, value) => total + value, 0);
    const average = values => {
        if (!values.length) return '--';
        const total = sum(values);
        // Finite inputs can overflow when added before division. Scaling first
        // keeps the fallback mean within the range of the original readings.
        if (Number.isFinite(total)) return (total / values.length).toFixed(1);
        const scale = values.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
        const scaledMean = values.reduce((total, value) => total + value / scale, 0) / values.length;
        return (scaledMean * scale).toFixed(1);
    };
    setMetric(avgTempEl, average(temperatures));
    setMetric(avgHumidityEl, average(humidities));
    setMetric(totalWeightEl, weights.length && !weightTotalUnavailable ? totalWeight.toFixed(2) : '--');

    setMetric(alertsCountEl, temperatures.length ? alerts : '--');
    const alertColor = alerts > 0 ? '#dc3545' : 'var(--primary-color)';
    const expectedColor = alerts > 0 ? 'rgb(220, 53, 69)' : alertColor;
    if (alertsCountEl.style.color !== expectedColor && alertsCountEl.style.color !== alertColor) {
        alertsCountEl.style.color = alertColor;
    }
}

// ============================================================================
// ZARZĄDZANIE SENSORAMI
// ============================================================================
function announceSensorTableStatus(message) {
    const status = document.getElementById('sensorTableStatus');
    // Polling should not repeatedly announce an unchanged availability state.
    if (status && status.textContent !== message) status.textContent = message;
}
const snapshotMarkup = new WeakMap();

function replaceSnapshotMarkup(container, markup) {
    // Keep ordinary polls from replacing unchanged controls and losing focus.
    if (snapshotMarkup.get(container) === markup) return;
    container.innerHTML = markup;
    snapshotMarkup.set(container, markup);
}

function renderSensorsTable(observedAt = Date.now() / 1000) {
    const tbody = document.getElementById('sensorsTable');
    if (!tbody) return;

    const sensors = [];
    let hivesWithoutReadings = 0;
    let hivesWithoutCO2Reading = 0;
    let hivesWithStaleReadings = 0;
    let hivesWithUnconfirmedReadingTime = 0;
    AppState.hives.forEach(hive => {
        const initialReadings = sensors.length;
        const lastRead = sampleTimestampMarkup(hive.timestamp, observedAt);
        const status = hiveConnectionStatus(hive, observedAt);
        if (Number.isFinite(hive.temperature)) sensors.push({ id: `TEMP-${hive.hive_id}`, type: 'Temperatura', hive: hive.hive_id, value: `${hive.temperature.toFixed(1)} °C`, status, lastRead });
        if (normalizePercentage(hive.humidity) !== null) sensors.push({ id: `HUM-${hive.hive_id}`, type: 'Wilgotność', hive: hive.hive_id, value: `${hive.humidity.toFixed(1)} %RH`, status, lastRead });
        if (Number.isFinite(hive.weight)) sensors.push({ id: `WGT-${hive.hive_id}`, type: 'Waga', hive: hive.hive_id, value: `${hive.weight.toFixed(3)} kg`, status, lastRead });
        if (normalizePercentage(hive.battery_level) !== null) sensors.push({ id: `BAT-${hive.hive_id}`, type: 'Bateria', hive: hive.hive_id, value: `${hive.battery_level} %`, status, lastRead });
        const co2 = co2Reading(hive.co2_available, hive.co2_eq);
        if (co2 !== null) sensors.push({ id: `CO2-${hive.hive_id}`, type: 'CO₂', hive: hive.hive_id, value: co2, status, lastRead });
        else if (hive.co2_available === true) hivesWithoutCO2Reading++;
        if (Number.isFinite(hive.voc_idx)) sensors.push({ id: `VOC-${hive.hive_id}`, type: 'Indeks VOC', hive: hive.hive_id, value: String(hive.voc_idx), status, lastRead });
        const audio = audioReading(hive.audio_dominant_freq);
        if (audio !== null) sensors.push({ id: `AUDIO-${hive.hive_id}`, type: 'Częstotliwość dźwięku', hive: hive.hive_id, value: audio, status, lastRead });
        const swarm = swarmReading(hive.swarm_probability);
        if (swarm !== null) sensors.push({ id: `SWARM-${hive.hive_id}`, type: 'Szacunek rojenia', hive: hive.hive_id, value: swarm, status, lastRead });
        const motion = motionReading(hive.motion_detected);
        if (motion !== null) sensors.push({ id: `MOTION-${hive.hive_id}`, type: 'Czujnik ruchu', hive: hive.hive_id, value: motion, status, lastRead });
        if (sensors.length === initialReadings) {
            hivesWithoutReadings++;
        } else {
            const sampleTime = normalizeSampleTimestamp(hive.timestamp);
            if (sampleTime === null || sampleTime > observedAt) hivesWithUnconfirmedReadingTime++;
            else if (observedAt - sampleTime > CONFIG.hiveFreshnessSeconds) hivesWithStaleReadings++;
        }
    });

    const partial = AppState.hiveSnapshotPartial === true;
    const warningRow = partial
        ? '<tr><td colspan="6">Niepełne dane z kolektora. Tabela obejmuje tylko odczytane ule.</td></tr>'
        : '';
    const noReadingCoverage = hivesWithoutReadings > 0
        ? `Bez odczytów sensorów: ${hivesWithoutReadings} z ${AppState.hives.length} odebranych uli.`
        : '';
    const missingCO2 = hivesWithoutCO2Reading > 0
        ? `Potwierdzony czujnik CO₂ bez odczytu (liczba uli): ${hivesWithoutCO2Reading}.`
        : '';
    const coverageRow = [noReadingCoverage, missingCO2].filter(Boolean)
        .map(message => `<tr><td colspan="6">${message}</td></tr>`).join('');
    if (sensors.length === 0) {
        const message = AppState.hives.length > 0
            ? (partial ? 'Brak odczytów sensorów w odebranej części danych' : 'Brak rzeczywistych odczytów sensorów')
            : AppState.hiveSnapshotAvailable === true
                ? 'Brak uli w kolektorze'
                : AppState.hiveSnapshotNoUsableRecords
                    ? NO_USABLE_HIVE_RECORDS
                    : AppState.hiveSnapshotReadFailed
                        ? 'Nie udało się odczytać danych z kolektora'
                        : 'Oczekiwanie na dane kolektora';
        announceSensorTableStatus([message + ".", noReadingCoverage, missingCO2].filter(Boolean).join(" "));
        replaceSnapshotMarkup(tbody, warningRow + coverageRow + `<tr><td colspan="6" style="text-align:center;color:#666;">${message}</td></tr>`);
        return;
    }

    const status = [
        partial ? 'Niepełne dane z kolektora.' : 'Odczytane dane sensorów.',
        hivesWithStaleReadings ? `Starsze odczyty (liczba uli): ${hivesWithStaleReadings}.` : '',
        hivesWithUnconfirmedReadingTime
            ? `Odczyty bez wiarygodnego czasu (liczba uli): ${hivesWithUnconfirmedReadingTime}.`
            : '',
        noReadingCoverage,
        missingCO2,
    ].filter(Boolean).join(' ');
    announceSensorTableStatus(status);
    replaceSnapshotMarkup(tbody, warningRow + coverageRow + sensors.map(sensor => `
        <tr>
            <th scope="row">${escapeHtml(sensor.id)}</th>
            <td>${escapeHtml(sensor.type)}</td>
            <td>${escapeHtml(sensor.hive)}</td>
            <td>${escapeHtml(sensor.value)}</td>
            <td><span class="card-status ${sensor.status.className}">${sensor.status.label}</span></td>
            <td>${sensor.lastRead}</td>
        </tr>
    `).join(''));
}

function showAddSensorModal() {
    alert('Konfiguracja sensorów przez WebUI nie jest obecnie obsługiwana.');
}
function renderEffectorsTable() {
    const tbody = document.getElementById('effectorsTable');
    if (!tbody) return;
    tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;color:#666;">Rzeczywisty stan efektorów nie jest jeszcze udostępniany przez API. Panel działa w trybie tylko do odczytu.</td></tr>';
}
function getEffectorName(type) {
    const names = {
        fan: '🌀 Wentylator',
        heater: '🔥 Grzałka',
        humidifier: '💧 Nawilżacz',
        feeder: '🍯 Podkarmiacz',
        light: '💡 Oświetlenie',
        alarm: '🚨 Alarm'
    };
    return names[type] || type;
}

function showAddEffectorModal() {
    alert('Konfiguracja efektorów przez WebUI jest wyłączona. Nie istnieje bezpieczny endpoint zapisu.');
}
function toggleEffectorState() {
    alert('Sterowanie efektorami jest wyłączone: kolektor nie udostępnia bezpiecznego endpointu zapisu.');
}

// ============================================================================
// DANE HISTORYCZNE
// ============================================================================
function loadHistoryData() {
    const canvas = document.getElementById('historyChart');
    if (!canvas) return;
    if (historyChart) {
        historyChart.destroy();
        historyChart = null;
    }
    canvas.style.display = 'none';
    const container = canvas.parentElement;
    let message = container.querySelector('.history-empty-state');
    if (!message) {
        message = document.createElement('p');
        message.className = 'history-empty-state';
        message.style.cssText = 'padding:2rem;text-align:center;color:#666;';
        container.appendChild(message);
    }
    message.textContent = 'Historia pomiarów nie jest obecnie udostępniana przez kolektor. Wykres pojawi się po wdrożeniu trwałego magazynu danych historycznych.';
}

function renderHistoryChart(labels, data, label) {
    const canvas = document.getElementById('historyChart');
    if (!canvas) {
        logMessage("error", "Canvas element not found for history chart");
        return;
    }
    
    let ctx;
    try {
        ctx = canvas.getContext('2d');
    } catch (error) {
        logMessage("error", "Failed to get 2D context from canvas", error.message);
        return;
    }
    
    if (historyChart) {
        try {
            historyChart.destroy();
        } catch (error) {
            logMessage("warn", "Error destroying previous chart instance", error.message);
        }
    }
    
    try {
        historyChart = new Chart(ctx, {
            type: 'line',
            data: {
                labels: labels,
                datasets: [{
                    label: label,
                    data: data,
                    borderColor: '#2c5f2d',
                    backgroundColor: 'rgba(44, 95, 45, 0.1)',
                    tension: 0.4,
                    fill: true
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: true,
                plugins: {
                    legend: {
                        display: true,
                        position: 'top'
                    }
                },
                scales: {
                    y: {
                        beginAtZero: false
                    }
                }
            }
        });
    } catch (error) {
        logMessage("error", "Failed to create Chart.js instance", error.message);
    }
}

// ============================================================================
// LOGI
// ============================================================================
function loadLogs() {
    const container = document.getElementById('logContainer');
    if (!container) return;
    container.textContent = 'Kolektor nie udostępnia obecnie endpointu dziennika. Nie są wyświetlane przykładowe ani fikcyjne wpisy.';
}
function clearLogs() {
    const container = document.getElementById('logContainer');
    if (container) container.textContent = 'Dziennik kolektora nie jest dostępny przez obecne API.';
}

// ============================================================================
// USTAWIENIA
// ============================================================================
function initSettings() {
    const form = document.getElementById('settingsForm');
    if (form) {
        form.addEventListener('submit', function(e) {
            e.preventDefault();
            
            const threshold = document.getElementById('alertThreshold')?.valueAsNumber;
            if (!Number.isFinite(threshold)) {
                alert('Podaj poprawny próg alarmowy temperatury. Ustawień nie zapisano.');
                return;
            }
            CONFIG.settings.refreshInterval = Math.min(300, Math.max(5, parseInt(document.getElementById('refreshInterval').value, 10) || 10));
            CONFIG.refreshInterval = CONFIG.settings.refreshInterval * 1000;
            CONFIG.settings.alertThreshold = threshold;
            
            // Zapisz konfigurację do backendu
            saveLocalPreferences();
            
            // Zrestartuj auto-refresh z nowym interwałem
            startAutoRefresh();
            
            alert('✅ Ustawienia zapisane!');
        });
    }
}

// ============================================================================
// LOKALNE PREFERENCJE PRZEGLĄDARKI
// ============================================================================
function saveLocalPreferences() {
    try {
        localStorage.setItem('apiaryguard.settings', JSON.stringify(CONFIG.settings));
        logMessage('info', 'Ustawienia zapisano lokalnie w tej przeglądarce.');
    } catch (error) {
        logMessage('error', 'Nie udało się zapisać ustawień lokalnych', error.message);
    }
}
let refreshTimer = null;
let countdownInterval = null;
let nextRefreshAt = null;

function startAutoRefresh() {
    clearAutoRefreshIntervals();
    const interval = CONFIG.refreshInterval;
    nextRefreshAt = performance.now() + interval;
    renderRefreshCountdown();
    refreshTimer = setInterval(async () => {
        nextRefreshAt = performance.now() + interval;
        renderRefreshCountdown();
        try {
            await refreshAllData();
        } catch (error) {
            const reason = typeof error?.message === 'string' && error.message.trim()
                ? error.message : 'Brak szczegółów błędu';
            logMessage("error", "Błąd podczas automatycznego odświeżania", reason);
        }
    }, interval);
    countdownInterval = setInterval(renderRefreshCountdown, 1000);
}

function clearAutoRefreshIntervals() {
    if (refreshTimer !== null) clearInterval(refreshTimer);
    if (countdownInterval !== null) clearInterval(countdownInterval);
    refreshTimer = null;
    countdownInterval = null;
}

function stopAutoRefresh() {
    clearAutoRefreshIntervals();
    nextRefreshAt = null;
    renderRefreshCountdown();
}

function renderRefreshCountdown() {
    const label = document.getElementById('refreshTimer');
    if (!label) return;
    const remaining = nextRefreshAt === null
        ? null : Math.max(0, Math.ceil((nextRefreshAt - performance.now()) / 1000));
    const message = remaining === null
        ? 'Automatyczne odświeżanie nieaktywne' : `Odświeżanie za: ${remaining}s`;
    if (label.textContent !== message) label.textContent = message;
}

async function refreshAllData() {
    if (AppState.isRefreshing) return;
    AppState.isRefreshing = true;
    const sensorRows = document.getElementById('sensorsTable');
    sensorRows?.setAttribute('aria-busy', 'true');
    const health = checkCollectorConnection().catch(error => {
        logMessage("warn", "Błąd odświeżania stanu kolektora", error?.message ?? "Brak szczegółów błędu");
    });
    try {
        // Ponawiaj próbę także po utracie łączności — bez danych demonstracyjnych.
        await fetchHiveData();
        // All views of this snapshot use the same freshness boundary.
        const observedAt = Date.now() / 1000;
        renderDashboard(observedAt);
        renderSensorsTable(observedAt);
        renderEffectorsTable();
    } catch (error) {
        logMessage("error", "Błąd odświeżania danych", error?.message ?? "Brak szczegółów błędu");
    } finally {
        // The sensor table describes the hive snapshot, not /health.
        sensorRows?.setAttribute('aria-busy', 'false');
        // Nie opóźniaj wyświetlenia uli, ale unikaj nakładających się odczytów.
        try {
            await health;
        } finally {
            AppState.isRefreshing = false;
        }
    }
}
// ============================================================================
// DEMO DANE (gdy brak połączenia z kolektorem)
// ============================================================================
function loadDemoData() {
    // Brak danych rzeczywistych oznacza pusty stan, nigdy fikcyjne pomiary.
    AppState.hives = [];
    AppState.hiveSnapshotAvailable = false;
    AppState.hiveSnapshotReadFailed = false;
    AppState.hiveSnapshotNoUsableRecords = false;
    AppState.sensors = [];
    AppState.effectors = [];
    AppState.hiveSnapshotPartial = false;
    renderDashboard();
    renderSensorsTable();
    renderEffectorsTable();
}

// ============================================================================
// MODALS
// ============================================================================
function closeModal(modalId) {
    const modal = document.getElementById(modalId);
    if (!modal) return;
    const hiveDetails = modalId === 'hiveDetailsModal';
    const restoreFocus = hiveDetails && modal.contains(document.activeElement);
    modal.classList.remove('active');
    if (hiveDetails) {
        const opener = AppState.hiveDetailsOpener;
        AppState.hiveDetailsOpener = null;
        AppState.openedHiveDetailsId = null;
        if (restoreFocus) {
            // A re-render can remove the opener, and a connected control
            // can still reject focus (for example, once it is disabled).
            if (opener?.isConnected && opener !== document.body) opener.focus?.();
            if (!opener || opener === document.body || document.activeElement !== opener) {
                document.querySelector('.nav-tab[data-tab="dashboard"]')?.focus();
            }
        }
    }
}

// Zamknij modal po kliknięciu poza zawartością - PRZENIESIONE DO DOMContentLoaded
// Ta funkcja jest wywoływana w initModals() wewnątrz DOMContentLoaded

// ============================================================================
// INICJALIZACJA MODALI
// ============================================================================
function initModals() {
    // Zamknij modal po kliknięciu poza zawartością
    document.querySelectorAll('.modal').forEach(modal => {
        modal.addEventListener('click', function(e) {
            if (e.target === this) {
                if (this.id === 'hiveDetailsModal') closeModal(this.id);
                else this.classList.remove('active');
            }
        });
    });
    const details = document.getElementById('hiveDetailsModal');
    details?.addEventListener('keydown', event => {
        if (!details.classList.contains('active') || event.defaultPrevented) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            closeModal('hiveDetailsModal');
        } else if (event.key === 'Tab') {
            // The read-only details have only the two close controls in the tab order.
            const buttons = details.querySelectorAll('button:not([disabled])');
            if (!buttons.length) return;
            const first = buttons[0];
            const last = buttons[buttons.length - 1];
            const active = document.activeElement;
            const onButton = Array.from(buttons).includes(active);
            if (!onButton || active === (event.shiftKey ? first : last)) {
                event.preventDefault();
                (event.shiftKey ? last : first).focus();
            }
        }
    });
    
    // Inicjalizacja formularzy
    initSensorForm();
    initEffectorForm();
}

function initSensorForm() {
    const form = document.getElementById('addSensorForm');
    if (form) {
        form.addEventListener('submit', event => {
            event.preventDefault();
            alert('Dodawanie sensorów jest niedostępne. Konfigurację sprzętu należy wykonać w systemie urządzenia.');
        });
    }
}
function initEffectorForm() {
    const form = document.getElementById('addEffectorForm');
    if (form) {
        form.addEventListener('submit', event => {
            event.preventDefault();
            alert('Dodawanie efektorów jest niedostępne. Sterowanie pozostaje wyłączone do czasu wdrożenia bezpiecznego API.');
        });
    }
}
function hiveHasSensorReadings(hive, co2, motion, audio, swarm) {
    return [hive.temperature, hive.weight, hive.voc_idx].some(Number.isFinite)
        || normalizePercentage(hive.humidity) !== null
        || normalizePercentage(hive.battery_level) !== null
        || [co2, motion, audio, swarm].some(reading => reading !== null);
}

function viewHiveDetails(hiveId) {
    const hive = AppState.hives.find(h => h.hive_id === hiveId);
    if (!hive) {
        if (AppState.hiveSnapshotAvailable !== true) {
            alert(`Nie można sprawdzić ula ${hiveId}: dane z kolektora są niedostępne.`);
        } else if (AppState.hiveSnapshotPartial === true) {
            alert(`Nie odebrano danych ula ${hiveId}: odpowiedź kolektora jest niepełna.`);
        } else {
            alert(`Nie znaleziono ula ${hiveId}`);
        }
        return;
    }
    
    const observedAt = Date.now() / 1000;
    const status = hiveConnectionStatus(hive, observedAt);
    const partialCoverage = AppState.hiveSnapshotPartial === true;
    const modal = document.getElementById('hiveDetailsModal');
    const modalContent = modal?.querySelector('.modal-content');
    if (modalContent) {
        AppState.openedHiveDetailsId = hive.hive_id;
        if (!modal.contains?.(document.activeElement)) {
            AppState.hiveDetailsOpener = document.activeElement;
        }
        const motion = motionReading(hive.motion_detected);
        const swarm = swarmReading(hive.swarm_probability);
        const audio = audioReading(hive.audio_dominant_freq);
        const co2 = co2Reading(hive.co2_available, hive.co2_eq);
        const coverageNote = partialCoverage
            ? '<p class="form-group">Niepełna odpowiedź kolektora. Niektóre rekordy innych uli pominięto.</p>'
            : '';
        const sampleBadges = [
            [Number.isFinite(hive.temperature), 'temp', 'Temperatura'],
            [normalizePercentage(hive.humidity) !== null, 'hum', 'Wilgotność'],
            [Number.isFinite(hive.weight), 'weight', 'Waga'],
            [normalizePercentage(hive.battery_level) !== null, 'bat', 'Bateria'],
            [co2 !== null, 'co2', `CO₂: ${co2}`],
            [audio !== null, 'audio', `Audio: ${audio}`],
            [swarm !== null, 'audio', `Rojenie: ${swarm}`],
            [Number.isFinite(hive.voc_idx), 'audio', `VOC: ${hive.voc_idx}`],
            [motion !== null, 'radar', `Ruch: ${motion}`]
        ].filter(([present]) => present).map(([, cls, label]) =>
            `<span class="sensor-badge badge-${cls}">${label}</span>`
        ).join(' ');
        modalContent.innerHTML = `
                <div class="modal-header">
                    <h2 id="hiveDetailsTitle" tabindex="-1">🐝 Szczegóły ula ${escapeHtml(hiveId)}</h2>
                    <button type="button" class="modal-close" aria-label="Zamknij szczegóły ula" onclick="closeModal('hiveDetailsModal')">&times;</button>
                </div>
                ${coverageNote}
                <p id="hiveDetailsReadNotice" role="status" class="form-group"></p>
                <div class="metric-grid" style="margin-bottom: 1rem;">
                    <div class="metric-item">
                        <div class="metric-value">${formatSensorReading(hive.temperature, 1)}</div>
                        <div class="metric-label">Temperatura</div>
                        <div class="metric-unit">°C</div>
                    </div>
                    <div class="metric-item">
                        <div class="metric-value">${formatSensorReading(normalizePercentage(hive.humidity), 1)}</div>
                        <div class="metric-label">Wilgotność</div>
                        <div class="metric-unit">%RH</div>
                    </div>
                    <div class="metric-item">
                        <div class="metric-value">${formatSensorReading(hive.weight, 3)}</div>
                        <div class="metric-label">Waga</div>
                        <div class="metric-unit">kg</div>
                    </div>
                    <div class="metric-item">
                        <div class="metric-value">${normalizePercentage(hive.battery_level) ?? '--'}</div>
                        <div class="metric-label">Bateria</div>
                        <div class="metric-unit">%</div>
                    </div>
                </div>
                <div class="form-group">
                    <label>Status ula:</label>
                    <span class="card-status ${status.className}">
                        ${status.label}
                    </span>
                </div>
                <div class="form-group">
                    <label>Czas rekordu ula:</label>
                    <p>${sampleTimestampMarkup(hive.timestamp, observedAt)}</p>
                </div>
                <div class="form-group">
                    <label>Dostępne odczyty:</label>
                    <div>${sampleBadges || 'Brak odczytów'}</div>
                    ${hive.co2_available === true && co2 === null ? '<p>CO₂: brak odczytu</p>' : ''}
                </div>
                <button class="btn btn-primary" onclick="closeModal('hiveDetailsModal')" style="width: 100%;">Zamknij</button>
            `;
        modal.classList.add('active');
        document.getElementById('hiveDetailsTitle')?.focus();
    } else {
        const reading = (value, decimals, unit) => Number.isFinite(value)
            ? `${formatSensorReading(value, decimals)} ${unit}` : '--';
        const temperature = reading(hive.temperature, 1, '°C');
        const humidity = reading(normalizePercentage(hive.humidity), 1, '%RH');
        const weight = reading(hive.weight, 3, 'kg');
        const battery = normalizePercentage(hive.battery_level);
        const batteryText = battery === null ? '--' : `${battery}%`;
        const vocText = Number.isFinite(hive.voc_idx) ? String(hive.voc_idx) : '--';
        const co2 = co2Reading(hive.co2_available, hive.co2_eq);
        const co2Line = hive.co2_available === true ? `\nCO₂: ${co2 ?? 'brak odczytu'}` : '';
        const coverageNote = partialCoverage
            ? '\nNiepełna odpowiedź kolektora. Niektóre rekordy innych uli pominięto.' : '';
        const motion = motionReading(hive.motion_detected);
        const audio = audioReading(hive.audio_dominant_freq);
        const swarm = swarmReading(hive.swarm_probability);
        const sensorNote = hiveHasSensorReadings(hive, co2, motion, audio, swarm)
            ? '' : '\nNie ma odczytów sensorów w tym rekordzie ula.';
        alert(`Szczegóły ula ${hiveId}: Temp=${temperature}, Wilgotność=${humidity}, Waga=${weight}\nBateria: ${batteryText}\nIndeks VOC: ${vocText}${co2Line}\nRuch: ${motion ?? '--'}\nCzęstotliwość dźwięku: ${audio ?? '--'}\nSzacunek rojenia: ${swarm ?? '--'}\nStatus ula: ${status.label}\nCzas rekordu ula: ${formatSampleTimestamp(hive.timestamp, observedAt)}${coverageNote}${sensorNote}`);
    }
}

function toggleEffector(hiveId) {
    alert(`Sterowanie efektorami ula ${hiveId} nie jest dostępne przez HTTP. Panel prezentuje wyłącznie dane odczytowe.`);
}
function editSensor() {
    alert('Edycja sensorów przez WebUI jest niedostępna — panel działa w trybie tylko do odczytu.');
}
function deleteSensor() {
    alert('Usuwanie sensorów przez WebUI jest niedostępne — panel działa w trybie tylko do odczytu.');
}
function editEffector() {
    alert('Edycja efektorów przez WebUI jest niedostępna — sterowanie pozostaje wyłączone.');
}
function exportData() {
    const dataStr = JSON.stringify(AppState.hives, null, 2);
    const blob = new Blob([dataStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `apiary_data_${new Date().toISOString().split('T')[0]}.json`;
    a.click();
    URL.revokeObjectURL(url);
}

// Form submissions są teraz obsługiwane w initSensorForm() i initEffectorForm()
// wywoływanych wewnątrz DOMContentLoaded przez initModals()

