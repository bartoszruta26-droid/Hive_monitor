const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ids = ['totalHives', 'onlineHives', 'avgTemp', 'avgHumidity',
    'totalWeight', 'alertsCount', 'hiveCards', 'sensorsTable', 'summaryCoverage'];
const elements = Object.fromEntries(ids.map(id => [id, { style: {} }]));
elements.sensorsTable.setAttribute = function (name, value) { this[name] = value; };
const detailsContent = { innerHTML: '' };
elements.hiveDetailsModal = {
    querySelector(selector) { return selector === '.modal-content' ? detailsContent : null; },
    classList: { add() {} },
};
const sandbox = vm.createContext({
    console,
    AbortSignal,
    alert: message => { sandbox.lastAlert = message; },
    fetch: async () => ({ ok: true, json: async () => sandbox.apiFixture }),
    document: {
        addEventListener() {},
        getElementById(id) { return elements[id] ?? null; },
    },
});
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8'), sandbox);

function observe(hives) {
    sandbox.hivesFixture = hives;
    vm.runInContext('AppState.hives = hivesFixture; updateSummaryMetrics()', sandbox);
    return Object.fromEntries(ids.map(id => [id, elements[id].textContent]));
}

function card(hive) {
    sandbox.hivesFixture = [{ id: 1, hive_id: 'TEST', ...hive }];
    vm.runInContext('AppState.hives = hivesFixture; renderDashboard()', sandbox);
    return elements.hiveCards.innerHTML;
}

const tests = [
    ['cards and details only format finite numeric temperature, humidity and weight', () => {
        for (const value of [0, NaN, Infinity, '25', null, undefined]) {
            const dash = card({ temperature: value, humidity: value, weight: value });
            vm.runInContext("viewHiveDetails('TEST')", sandbox);
            for (const [label, digits] of [['Temperatura', 1], ['Wilgotność', 1], ['Waga', 3]]) {
                const expected = value === 0 ? '0[.]' + '0'.repeat(digits) : '--';
                const metric = new RegExp(
                    '<div class="metric-value">' + expected +
                    '</div>\\s*<div class="metric-label">' + label + '</div>'
                );
                assert.match(dash, metric);
                assert.match(detailsContent.innerHTML, metric);
            }
        }
    }],
    ['CO2 card requires confirmed availability and no placeholder ppm', () => {
        for (const available of [false, null, undefined, 'true', 1]) {
            assert.doesNotMatch(card({ co2_available: available, co2_eq: 650 }),
                                /badge-co2/);
            vm.runInContext("viewHiveDetails('TEST')", sandbox);
            assert.doesNotMatch(detailsContent.innerHTML, /badge-co2/);
        }
        assert.match(card({ co2_available: true, co2_eq: 650 }), /CO₂: 650 ppm</);
        for (const missing of [null, undefined, NaN, Infinity, -1, 0, '650']) {
            const dash = card({ co2_available: true, co2_eq: missing });
            assert.match(dash, /CO₂: brak odczytu</);
            assert.doesNotMatch(dash, / ppm</);
        }
    }],
    ['battery details and dashboard distinguish zero percent from unavailable', () => {
        for (const [value, expected] of [[0, '0'], [48.5, '48\\.5'], [100, '100'], [null, '--'], [undefined, '--'], [NaN, '--'], [Infinity, '--'], ['25', '--']]) {
            const dash = card({ battery_level: value });
            vm.runInContext("viewHiveDetails('TEST')", sandbox);
            const metric = new RegExp(
                '<div class="metric-value">' + expected +
                '</div>\\s*<div class="metric-label">Bateria</div>'
            );
            assert.match(dash, metric);
            assert.match(detailsContent.innerHTML, metric);
        }
    }],

    ['motion status distinguishes confirmed yes, confirmed no and unavailable', () => {
        for (const [value, label] of [[1, 'TAK'], [true, 'TAK'], [0, 'NIE'], [false, 'NIE'],
                [null, '--'], [undefined, '--'], ['0', '--'], [2, '--']]) {
            assert.ok(card({ motion_detected: value }).includes('Ruch: ' + label + '<'),
                'unexpected motion label for ' + String(value));
            vm.runInContext("viewHiveDetails('TEST')", sandbox);
            if (label === '--') {
                assert.doesNotMatch(detailsContent.innerHTML, /badge-radar/);
                assert.match(detailsContent.innerHTML, /Brak odczytów/);
            } else {
                assert.ok(detailsContent.innerHTML.includes('badge-radar">Ruch: ' + label + '<'));
                assert.doesNotMatch(detailsContent.innerHTML, /Brak odczytów/);
            }
        }
    }],
    ['audio availability agrees between a dashboard card and its details', () => {
        for (const value of [null, undefined, 0, -5, NaN, Infinity, '25']) {
            const dash = card({ audio_dominant_freq: value });
            assert.doesNotMatch(dash, /<strong>Audio:<\/strong>/);
            vm.runInContext("viewHiveDetails('TEST')", sandbox);
            assert.doesNotMatch(detailsContent.innerHTML, /badge-audio/);
        }
        assert.match(card({ audio_dominant_freq: 25 }), /<strong>Audio:<\/strong> 25 Hz/);
        vm.runInContext("viewHiveDetails('TEST')", sandbox);
        assert.match(detailsContent.innerHTML, /badge-audio\">Audio: 25 Hz</);
        assert.match(card({ audio_dominant_freq: 0.25 }), /<strong>Audio:<\/strong> 0\.25 Hz/);
        vm.runInContext("viewHiveDetails('TEST')", sandbox);
        assert.match(detailsContent.innerHTML, /badge-audio">Audio: 0\.25 Hz</);
    }],
    ['VOC distinguishes zero from unavailable', () => {
        for (const value of [0, 8, null, undefined, '8', NaN, Infinity]) {
            const dash = card({ voc_idx: value });
            vm.runInContext("viewHiveDetails('TEST')", sandbox);
            if (Number.isFinite(value)) {
                assert.match(dash, new RegExp('VOC: ' + value + '<'));
                assert.match(detailsContent.innerHTML, new RegExp('VOC: ' + value + '<'));
                assert.doesNotMatch(detailsContent.innerHTML, /Brak odczytów/);
            } else {
                assert.match(dash, /VOC: --</);
                assert.doesNotMatch(detailsContent.innerHTML, /VOC:/);
            }
        }
    }],
    ['audio card distinguishes unavailable probability from a reported zero', () => {
        assert.match(card({ audio_dominant_freq: 25, swarm_probability: null }),
                     /Rojenie: --/);
        assert.match(card({ audio_dominant_freq: 25, swarm_probability: 0 }),
                     /Rojenie: 0\.0%/);
    }],
    ['valid swarm estimate is available even when frequency is missing', () => {
        for (const [value, expected] of [[0, '0.0%'], [0.125, '12.5%'], [1, '100.0%']]) {
            assert.ok(card({ swarm_probability: value }).includes('Rojenie: ' + expected));
            assert.doesNotMatch(elements.hiveCards.innerHTML, /<strong>Audio:<\/strong>/);
            vm.runInContext("viewHiveDetails('TEST')", sandbox);
            assert.ok(detailsContent.innerHTML.includes('Rojenie: ' + expected));
        }
        assert.doesNotMatch(card({ swarm_probability: null }), /Rojenie:/);
        vm.runInContext("viewHiveDetails('TEST')", sandbox);
        assert.doesNotMatch(detailsContent.innerHTML, /Rojenie:/);
    }],
    ['swarming uses a fraction between zero and one without clamping', () => {
        for (const [value, expected] of [[0, '0.0%'], [0.125, '12.5%'], [1, '100.0%'],
                [-0.01, '--'], [1.01, '--'], [100, '--'], [Infinity, '--'], ['0.25', '--']]) {
            assert.ok(card({ audio_dominant_freq: 25, swarm_probability: value })
                .includes('Rojenie: ' + expected), 'unexpected label for ' + String(value));
        }
    }],
    ['out-of-range humidity is unavailable across the interface', () => {
        for (const value of [-1, 101]) {
            assert.match(card({ humidity: value }), /<div class="metric-value">--<\/div>\s*<div class="metric-label">Wilgotność/);
            vm.runInContext("viewHiveDetails('TEST'); renderSensorsTable()", sandbox);
            assert.match(detailsContent.innerHTML, /<div class="metric-value">--<\/div>\s*<div class="metric-label">Wilgotność/);
            assert.doesNotMatch(elements.sensorsTable.innerHTML, /HUM-TEST/);
        }
        const summary = observe([{ humidity: 0 }, { humidity: 100 }, { humidity: 101 }, { humidity: -10 }]);
        assert.equal(summary.avgHumidity, '50.0');
    }],
    ['temperature alerts count only finite readings above the configured threshold', () => {
        const original = vm.runInContext('CONFIG.settings.alertThreshold', sandbox);
        try {
            vm.runInContext('CONFIG.settings.alertThreshold = -5', sandbox);
            const summary = observe([null, undefined, NaN, Infinity, '50', true, -6, -5, 0, 7]
                .map(temperature => ({ temperature })));
            assert.equal(summary.alertsCount, 2);
        } finally {
            vm.runInContext('CONFIG.settings.alertThreshold = ' + original, sandbox);
        }
    }],
    ['missing values do not dilute averages', () => {
        const result = observe([
            { temperature: 24, humidity: null, weight: 20, is_online: true },
            { temperature: null, humidity: 54, weight: null, is_online: false },
        ]);
        assert.equal(result.avgTemp, '24.0');
        assert.equal(result.avgHumidity, '54.0');
        assert.equal(result.totalWeight, '20.00');
        assert.equal(result.totalHives, 2);
    }],
    ['a real zero is visible', () => {
        const result = observe([{ temperature: 0, humidity: 0, weight: 0 }]);
        assert.equal(result.avgTemp, '0.0');
        assert.equal(result.avgHumidity, '0.0');
        assert.equal(result.totalWeight, '0.00');
    }],
    ['no valid samples remains unavailable', () => {
        const result = observe([{ temperature: null, humidity: NaN, weight: Infinity }]);
        assert.equal(result.avgTemp, '--');
        assert.equal(result.avgHumidity, '--');
        assert.equal(result.totalWeight, '--');
    }],
];
tests.push(['collector retains relative humidity endpoints and rejects out-of-range values', async () => {
    for (const [input, expected] of [[0, 0], ['42.5', 42.5], [100, 100], [-1, null], ['101', null]]) {
        sandbox.apiFixture = { hives: { TEST: { hum: input } } };
        const [hive] = await vm.runInContext('fetchHiveData()', sandbox);
        assert.equal(hive.humidity, expected, String(input));
    }
}]);
tests.push(['collector stores only numeric fractions for swarming probability', async () => {
    for (const [input, expected] of [[0, 0], ['.125', 0.125], [1, 1],
            ['-0.01', null], [1.01, null], [100, null], [true, null]]) {
        sandbox.apiFixture = { hives: { TEST: { audio: { freq: 25, swarm_prob: input } } } };
        const [hive] = await vm.runInContext('fetchHiveData()', sandbox);
        assert.equal(hive.swarm_probability, expected, String(input));
    }
}]);
tests.push(['collector time is not a substitute for missing hive sample time', async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const invalid of [null, undefined, true, 'not a time', ' ', -1, 0, 1e20]) {
        sandbox.apiFixture = { timestamp: now, hives: { TEST: { last_seen: invalid, online: true } } };
        const [hive] = await vm.runInContext('fetchHiveData()', sandbox);
        assert.equal(hive.timestamp, null, String(invalid));
        assert.equal(hive.is_online, false, String(invalid));
    }
    sandbox.apiFixture = { timestamp: now + 5, hives: { TEST: { last_seen: String(now - 5), online: true } } };
    const [valid] = await vm.runInContext('fetchHiveData()', sandbox);
    assert.equal(valid.timestamp, now - 5);
    assert.equal(valid.is_online, true);
}]);

tests.push(['sensor table and dialog render a valid sample time or an explicit absence', () => {
    for (const bad of [null, undefined, true, NaN, Infinity, 'invalid', -1, 0, 1e20]) {
        card({ timestamp: bad, temperature: 21 });
        vm.runInContext('renderSensorsTable()', sandbox);
        const panel = elements.sensorsTable.innerHTML;
        vm.runInContext("viewHiveDetails('TEST')", sandbox);
        assert.match(panel, /Brak znacznika czasu/);
        assert.match(detailsContent.innerHTML, /Brak znacznika czasu/);
    }
    const now = 1760000000;
    const rendered = new Date(now * 1000).toLocaleString('pl-PL');
    card({ timestamp: now, temperature: 21 });
    vm.runInContext('renderSensorsTable()', sandbox);
    assert.ok(elements.sensorsTable.innerHTML.includes(rendered));
    vm.runInContext("viewHiveDetails('TEST')", sandbox);
    assert.ok(detailsContent.innerHTML.includes(rendered));
}]);

tests.push(['collector placeholders are unavailable, never false zero or one readings', async () => {
    for (const bad of [false, true, [], [12], {}, ' ', '', '0x10', 'unknown', '1e500']) {
        sandbox.apiFixture = { hives: { TEST: {
            temp: bad, hum: bad, weight: bad, bat: bad, voc: bad,
            audio: { freq: bad, swarm_prob: bad }
        } } };
        const [hive] = await vm.runInContext('fetchHiveData()', sandbox);
        for (const field of ['temperature', 'humidity', 'weight', 'battery_level',
            'voc_idx', 'audio_dominant_freq', 'swarm_probability']) {
            assert.equal(hive[field], null, field + ' for ' + JSON.stringify(bad));
        }
    }
}]);

tests.push(['collector retains genuine zero and decimal readings', async () => {
    sandbox.apiFixture = { hives: { TEST: {
        temp: ' -2.5 ', hum: 0, weight: '1.25e1', bat: '0',
        voc: 8, audio: { freq: '.5', swarm_prob: 0 }
    } } };
    const [hive] = await vm.runInContext('fetchHiveData()', sandbox);
    assert.deepEqual([hive.temperature, hive.humidity, hive.weight, hive.battery_level,
        hive.voc_idx, hive.audio_dominant_freq, hive.swarm_probability], [-2.5, 0, 12.5, 0, 8, 0.5, 0]);
}]);


tests.push(['battery percentages outside the collector contract are unavailable everywhere', () => {
    for (const [value, expected] of [[-1, '--'], [100.01, '--'], [0, '0'], [100, '100']]) {
        const metric = new RegExp(
            '<div class="metric-value">' + expected +
            '</div>\\s*<div class="metric-label">Bateria</div>'
        );
        assert.match(card({ battery_level: value }), metric);
        vm.runInContext("viewHiveDetails('TEST'); renderSensorsTable()", sandbox);
        assert.match(detailsContent.innerHTML, metric);
        if (expected === '--') {
            assert.doesNotMatch(elements.sensorsTable.innerHTML, /BAT-TEST/);
        } else {
            assert.match(elements.sensorsTable.innerHTML, /BAT-TEST/);
        }
    }
}]);
tests.push(['collector accepts battery endpoints and numeric decimals but not out-of-range values', async () => {
    for (const [input, expected] of [[-1, null], ['100.01', null], [0, 0],
            ['48.5', 48.5], [100, 100]]) {
        sandbox.apiFixture = { hives: { TEST: { bat: input } } };
        const [hive] = await vm.runInContext('fetchHiveData()', sandbox);
        assert.equal(hive.battery_level, expected, String(input));
    }
}]);

tests.push(['details fallback distinguishes missing samples from actual zero readings', () => {
    const savedModal = elements.hiveDetailsModal;
    try {
        for (const modal of [null, { querySelector: () => null, classList: { add() {} } }]) {
            elements.hiveDetailsModal = modal;
            card({ temperature: null, humidity: 101, weight: NaN });
            sandbox.lastAlert = null;
            vm.runInContext("viewHiveDetails('TEST')", sandbox);
            assert.equal(sandbox.lastAlert, "Szczegóły ula TEST: Temp=--, Wilgotność=--, Waga=--\nBateria: --\nIndeks VOC: --\nRuch: --\nCzęstotliwość dźwięku: --\nSzacunek rojenia: --\nStatus ula: NIEPOTWIERDZONY\nCzas rekordu ula: Brak znacznika czasu\nNie ma odczytów sensorów w tym rekordzie ula.");
            card({ temperature: 0, humidity: 0, weight: 0 });
            vm.runInContext("viewHiveDetails('TEST')", sandbox);
            assert.equal(sandbox.lastAlert, "Szczegóły ula TEST: Temp=0.0 °C, Wilgotność=0.0 %RH, Waga=0.000 kg\nBateria: --\nIndeks VOC: --\nRuch: --\nCzęstotliwość dźwięku: --\nSzacunek rojenia: --\nStatus ula: NIEPOTWIERDZONY\nCzas rekordu ula: Brak znacznika czasu");
        }
    } finally {
        elements.hiveDetailsModal = savedModal;
    }
}]);

tests.push(['detail badges describe available samples rather than sensor inventory', () => {
    card({ temperature: null, humidity: 101, weight: undefined, battery_level: -1,
        co2_available: true, co2_eq: null });
    vm.runInContext("viewHiveDetails('TEST')", sandbox);
    assert.match(detailsContent.innerHTML, /Dostępne odczyty/);
    assert.match(detailsContent.innerHTML, /Brak odczytów/);
    assert.doesNotMatch(detailsContent.innerHTML, /sensor-badge/);

    card({ temperature: 0, humidity: 0, weight: 0, battery_level: 0,
        co2_available: true, co2_eq: 650, audio_dominant_freq: 25 });
    vm.runInContext("viewHiveDetails('TEST')", sandbox);
    for (const badge of ['temp', 'hum', 'weight', 'bat', 'co2', 'audio']) {
        assert.match(detailsContent.innerHTML, new RegExp('sensor-badge badge-' + badge));
    }
    assert.doesNotMatch(detailsContent.innerHTML, /Brak odczytów/);
}]);

tests.push(['only confirmed online status counts and appears as online', () => {
    const fixtures = [true, false, undefined, null, "true", "false", 1, 0];
    assert.equal(observe(fixtures.map(is_online => ({ is_online }))).onlineHives, 1);
    for (const is_online of fixtures) {
        const expected = is_online === true ? 'status-online' : is_online === false ? 'status-offline' : 'status-warning';
        const badge = new RegExp('card-status ' + expected);
        assert.match(card({ is_online, temperature: 0 }), badge);
        vm.runInContext("viewHiveDetails('TEST'); renderSensorsTable()", sandbox);
        assert.match(detailsContent.innerHTML, badge);
        assert.match(elements.sensorsTable.innerHTML, badge);
    }
}]);

tests.push(['a malformed collector row does not discard other valid hives', async () => {
    sandbox.apiFixture = { hives: { BAD: null, GOOD: { temp: 0 }, WRONG: [] } };
    const mapped = await vm.runInContext('fetchHiveData()', sandbox);
    assert.equal(mapped.length, 1);
    assert.equal(mapped[0].hive_id, 'GOOD');
    assert.equal(mapped[0].temperature, 0);
    assert.equal(vm.runInContext('AppState.isConnected', sandbox), true);

    sandbox.apiFixture = [null, { hive_id: 'GOOD', temperature: 0 }, 42, []];
    const array = await vm.runInContext('fetchHiveData()', sandbox);
    assert.equal(array.length, 1);
    assert.equal(array[0].hive_id, 'GOOD');

    sandbox.apiFixture = [null, false];
    assert.equal((await vm.runInContext('fetchHiveData()', sandbox)).length, 0);
    assert.equal(vm.runInContext('AppState.isConnected', sandbox), false);
    sandbox.apiFixture = [];
    assert.equal((await vm.runInContext('fetchHiveData()', sandbox)).length, 0);
    assert.equal(vm.runInContext('AppState.isConnected', sandbox), true);
}]);

tests.push(['legacy hive identifiers resolve consistently in table and details', async () => {
    sandbox.apiFixture = [
        { temperature: 20 }, { id: false, temperature: 21 },
        { id: 0, temperature: 0 }, { hive_id: 'REAL', id: 7, temperature: 22 }
    ];
    const records = await vm.runInContext('fetchHiveData()', sandbox);
    assert.deepEqual(Array.from(records, record => record.hive_id), ['UL-0', 'REAL']);
    vm.runInContext("renderDashboard(); renderSensorsTable(); viewHiveDetails('UL-0')", sandbox);
    assert.match(elements.hiveCards.innerHTML, /UL-0/);
    assert.match(elements.sensorsTable.innerHTML, /TEMP-UL-0/);
    assert.match(detailsContent.innerHTML, /Szczegóły ula UL-0/);
    assert.doesNotMatch(elements.hiveCards.innerHTML, /UL-undefined/);
}]);

tests.push(['ambiguous normalized hive identifiers cannot display another row', async () => {
    sandbox.apiFixture = [
        { hive_id: 'UL-2', temperature: 27 },
        { id: 2, temperature: 30 },
        { hive_id: ' UNIQUE ', temperature: 0 },
        { hive_id: ' H3 ', temperature: 15 },
        { hive_id: 'H3', temperature: 16 },
    ];
    const records = await vm.runInContext('fetchHiveData()', sandbox);
    assert.deepEqual(Array.from(records, record => record.hive_id), ['UNIQUE']);
    vm.runInContext('renderDashboard(); renderSensorsTable()', sandbox);
    assert.doesNotMatch(elements.hiveCards.innerHTML, /UL-2|H3/);
    assert.doesNotMatch(elements.sensorsTable.innerHTML, /UL-2|H3/);
    assert.match(elements.sensorsTable.innerHTML, /TEMP-UNIQUE/);

    sandbox.apiFixture = [{ id: 2 }, { hive_id: 'UL-2' }];
    assert.equal((await vm.runInContext('fetchHiveData()', sandbox)).length, 0);
    assert.equal(vm.runInContext('AppState.isConnected', sandbox), false);
}]);

tests.push(['legacy online status requires a fresh confirmed sample timestamp', async () => {
    const now = Math.floor(Date.now() / 1000);
    sandbox.apiFixture = [
        { hive_id: 'FRESH', is_online: true, timestamp: String(now - 5), temperature: 0 },
        { hive_id: 'STALE', is_online: true, timestamp: now - 120, temperature: 21 },
        { hive_id: 'FUTURE', is_online: true, timestamp: now + 120 },
        { hive_id: 'NO-TIME', is_online: true },
        { hive_id: 'OFFLINE', is_online: false, timestamp: now - 5 },
    ];
    const records = await vm.runInContext('fetchHiveData()', sandbox);
    assert.deepEqual(Array.from(records, record => record.is_online), [true, false, false, false, false]);
    assert.deepEqual(Array.from(records, record => record.timestamp), [now - 5, now - 120, now + 120, null, now - 5]);
    assert.equal(records[0].temperature, 0);
    assert.equal(records[1].temperature, 21);
}]);

tests.push(['confirmed CO₂ uses the same ppm number in overview and details', () => {
    const dashboard = card({ co2_available: true, co2_eq: 650.25 });
    vm.runInContext("viewHiveDetails('TEST')", sandbox);
    assert.match(dashboard, /CO₂: 650\.25 ppm</);
    assert.match(detailsContent.innerHTML, /CO₂: 650\.25 ppm</);

    for (const [available, ppm] of [[false, 650.25], ['true', 650.25],
        [true, null], [true, 0], [true, '650.25'], [true, Infinity]]) {
        const overview = card({ co2_available: available, co2_eq: ppm });
        vm.runInContext("viewHiveDetails('TEST')", sandbox);
        assert.doesNotMatch(overview, /CO₂: [^<]+ ppm</);
        assert.doesNotMatch(detailsContent.innerHTML, /badge-co2/);
    }
}]);

tests.push(['sensor table lists confirmed CO₂ without requiring another sensor', () => {
    card({ co2_available: true, co2_eq: 650.25 });
    vm.runInContext('renderSensorsTable()', sandbox);
    assert.match(elements.sensorsTable.innerHTML, /CO2-TEST/);
    assert.match(elements.sensorsTable.innerHTML, /650\.25 ppm/);
    assert.doesNotMatch(elements.sensorsTable.innerHTML, /Brak rzeczywistych odczytów/);

    for (const [available, ppm] of [[false, 650.25], ['true', 650.25], [true, null],
        [true, 0], [true, '650.25'], [true, Infinity]]) {
        card({ co2_available: available, co2_eq: ppm });
        vm.runInContext('renderSensorsTable()', sandbox);
        assert.doesNotMatch(elements.sensorsTable.innerHTML, /CO2-TEST/);
        assert.match(elements.sensorsTable.innerHTML, /Brak rzeczywistych odczytów/);
        assert.equal(elements.sensorsTable.innerHTML.includes('Potwierdzony czujnik CO₂ bez odczytu'),
            available === true);
    }
}]);

tests.push(['sensor table shows audio frequency without implying a swarm reading', () => {
    card({ audio_dominant_freq: 0.25 });
    vm.runInContext('renderSensorsTable()', sandbox);
    assert.match(elements.sensorsTable.innerHTML, /AUDIO-TEST/);
    assert.match(elements.sensorsTable.innerHTML, /0\.25 Hz/);
    assert.doesNotMatch(elements.sensorsTable.innerHTML, /Brak rzeczywistych odczytów|Rojenie/);

    for (const value of [null, 0, -0.25, '0.25', Infinity, true]) {
        card({ audio_dominant_freq: value, swarm_probability: 50 });
        vm.runInContext('renderSensorsTable()', sandbox);
        assert.doesNotMatch(elements.sensorsTable.innerHTML, /AUDIO-TEST/);
        assert.match(elements.sensorsTable.innerHTML, /Brak rzeczywistych odczytów/);
    }
}]);

tests.push(['sensor table lists a confirmed numeric VOC index, including zero', () => {
    for (const value of [0, 7.25, null, '', '7.25', true, NaN, Infinity]) {
        card({ voc_idx: value });
        vm.runInContext('renderSensorsTable()', sandbox);
        const row = elements.sensorsTable.innerHTML;
        if (Number.isFinite(value)) {
            assert.match(row, /VOC-TEST/);
            assert.ok(row.includes('<td>' + value + '</td>'));
            assert.doesNotMatch(row, /Brak rzeczywistych odczytów/);
        } else {
            assert.doesNotMatch(row, /VOC-TEST/);
            assert.match(row, /Brak rzeczywistych odczytów/);
        }
    }
}]);

tests.push(['sensor table distinguishes confirmed no motion from missing data', () => {
    for (const [value, label] of [[false, 'NIE'], [0, 'NIE'], [true, 'TAK'], [1, 'TAK'],
        [null, null], [undefined, null], ['0', null], [2, null]]) {
        card({ motion_detected: value });
        vm.runInContext('renderSensorsTable()', sandbox);
        const row = elements.sensorsTable.innerHTML;
        if (label === null) {
            assert.doesNotMatch(row, /MOTION-TEST/);
            assert.match(row, /Brak rzeczywistych odczytów/);
        } else {
            assert.match(row, /MOTION-TEST/);
            assert.ok(row.includes('<td>' + label + '</td>'));
            assert.doesNotMatch(row, /Brak rzeczywistych odczytów/);
        }
    }
}]);

tests.push(['unknown temperature is not zero temperature alerts', () => {
    assert.equal(observe([]).alertsCount, '--');
    assert.equal(observe([{ temperature: null }, { temperature: '0' }]).alertsCount, '--');
    assert.equal(observe([{ temperature: 0 }]).alertsCount, 0);
    assert.equal(observe([{ temperature: 99 }, { temperature: null }]).alertsCount, 1);
}]);

tests.push(['fractional audio above one Hz is consistent in all three views', () => {
    const overview = card({ audio_dominant_freq: 25.75 });
    vm.runInContext("viewHiveDetails('TEST'); renderSensorsTable()", sandbox);
    assert.match(overview, /Audio:<\/strong> 25\.75 Hz/);
    assert.match(detailsContent.innerHTML, /Audio: 25\.75 Hz/);
    assert.match(elements.sensorsTable.innerHTML, /25\.75 Hz/);
}]);

tests.push(['sensor table lists a swarm estimate independently of audio frequency', () => {
    for (const [value, label] of [[0, '0.0%'], [0.625, '62.5%'], [1, '100.0%'],
        [null, null], [-0.1, null], [1.01, null], ['0', null]]) {
        card({ swarm_probability: value, audio_dominant_freq: null });
        vm.runInContext('renderSensorsTable()', sandbox);
        const row = elements.sensorsTable.innerHTML;
        assert.doesNotMatch(row, /AUDIO-TEST/);
        if (label === null) {
            assert.doesNotMatch(row, /SWARM-TEST/);
        } else {
            assert.match(row, /SWARM-TEST/);
            assert.match(row, /Szacunek rojenia/);
            assert.ok(row.includes('<td>' + label + '</td>'));
        }
    }
}]);

tests.push(['legacy collector rows preserve numeric strings without inventing missing samples', async () => {
    const now = Math.floor(Date.now() / 1000);
    sandbox.apiFixture = [
        { hive_id: 'REAL', timestamp: now, temperature: '0', humidity: '53.5', weight: '1.25',
            battery_level: '0', voc_idx: '0', audio_dominant_freq: '25.75', swarm_probability: '0.5' },
        { hive_id: 'ABSENT', timestamp: now, temperature: '', humidity: '110', weight: '---',
            battery_level: '-1', voc_idx: null, audio_dominant_freq: 'NaN', swarm_probability: '2' }
    ];
    const records = await vm.runInContext('fetchHiveData()', sandbox);
    const fields = ['temperature', 'humidity', 'weight', 'battery_level', 'voc_idx',
        'audio_dominant_freq', 'swarm_probability'];
    assert.deepEqual(fields.map(k => records[0][k]), [0, 53.5, 1.25, 0, 0, 25.75, 0.5]);
    assert.deepEqual(fields.map(k => records[1][k]), fields.map(() => null));
    vm.runInContext('renderSensorsTable()', sandbox);
    assert.match(elements.sensorsTable.innerHTML, /25[.]75 Hz/);
    assert.doesNotMatch(elements.sensorsTable.innerHTML, /BAT-ABSENT/);
}]);

tests.push(['a failed snapshot is not the same as a confirmed empty hive collection', async () => {
    sandbox.apiFixture = { hives: {} };
    await vm.runInContext('fetchHiveData()', sandbox);
    vm.runInContext('renderDashboard()', sandbox);
    assert.equal(elements.totalHives.textContent, 0);
    assert.equal(elements.onlineHives.textContent, 0);

    sandbox.apiFixture = null;
    await vm.runInContext('fetchHiveData()', sandbox);
    vm.runInContext('renderDashboard()', sandbox);
    assert.equal(elements.totalHives.textContent, '--');
    assert.equal(elements.onlineHives.textContent, '--');

    sandbox.apiFixture = [];
    await vm.runInContext('fetchHiveData()', sandbox);
    vm.runInContext('renderDashboard()', sandbox);
    assert.equal(elements.totalHives.textContent, 0);
    assert.equal(elements.onlineHives.textContent, 0);
}]);

tests.push(['dashboard explains confirmed empty collections separately from unavailable snapshots', async () => {
    sandbox.apiFixture = null;
    await vm.runInContext('fetchHiveData();', sandbox);
    vm.runInContext('renderDashboard()', sandbox);
    assert.match(elements.hiveCards.innerHTML, /Brak danych z uli/);
    assert.match(elements.hiveCards.innerHTML, /Sprawdź połączenie/);
    assert.doesNotMatch(elements.hiveCards.innerHTML, /Kolektor odpowiada/);

    for (const empty of [{ hives: {} }, []]) {
        sandbox.apiFixture = empty;
        await vm.runInContext('fetchHiveData();', sandbox);
        vm.runInContext('renderDashboard()', sandbox);
        assert.match(elements.hiveCards.innerHTML, /Brak uli w kolektorze/);
        assert.match(elements.hiveCards.innerHTML, /Kolektor odpowiada/);
        assert.doesNotMatch(elements.hiveCards.innerHTML, /Sprawdź połączenie/);
    }
}]);

tests.push(['sensor table distinguishes unavailable snapshots from empty hives and missing readings', async () => {
    sandbox.apiFixture = null;
    await vm.runInContext('fetchHiveData()', sandbox);
    vm.runInContext('renderSensorsTable()', sandbox);
    assert.match(elements.sensorsTable.innerHTML, /Nie udało się odczytać danych z kolektora/);
    assert.doesNotMatch(elements.sensorsTable.innerHTML, /Brak rzeczywistych odczytów/);

    sandbox.apiFixture = { hives: {} };
    await vm.runInContext('fetchHiveData()', sandbox);
    vm.runInContext('renderSensorsTable()', sandbox);
    assert.match(elements.sensorsTable.innerHTML, /Brak uli w kolektorze/);

    sandbox.apiFixture = { hives: { FICT: { online: false } } };
    await vm.runInContext('fetchHiveData()', sandbox);
    vm.runInContext('renderSensorsTable()', sandbox);
    assert.match(elements.sensorsTable.innerHTML, /Brak rzeczywistych odczytów sensorów/);
}]);

tests.push(['dashboard discloses a partial collector snapshot and clears the notice after recovery', async () => {
    const render = async fixture => {
        sandbox.apiFixture = fixture;
        await vm.runInContext('fetchHiveData()', sandbox);
        vm.runInContext('renderDashboard()', sandbox);
        return elements.hiveCards.innerHTML;
    };

    for (const partial of [
        { hives: { FICT: { temp: 24 }, BROKEN: null } },
        [{ hive_id: 'FICT', temperature: 24 }, { temperature: 20 }]
    ]) {
        assert.match(await render(partial), /Niepełne dane z kolektora/);
        assert.equal(elements.totalHives.textContent, 1);
        assert.match(elements.hiveCards.innerHTML, /FICT/);
        assert.doesNotMatch(await render({ hives: { FICT: { temp: 24 } } }), /Niepełne dane/);
        assert.match(await render(partial), /Niepełne dane z kolektora/);
        assert.doesNotMatch(await render(null), /Niepełne dane/);
        assert.equal(elements.totalHives.textContent, '--');
    }
}]);

tests.push(['sensor table identifies partial snapshots even when no received rows have readings', async () => {
    const render = async fixture => {
        sandbox.apiFixture = fixture;
        await vm.runInContext('fetchHiveData()', sandbox);
        vm.runInContext('renderSensorsTable()', sandbox);
        return elements.sensorsTable.innerHTML;
    };

    const partialWithReading = await render({ hives: { FICT: { temp: 0 }, INVALID: null } });
    assert.match(partialWithReading, /Niepełne dane z kolektora/);
    assert.match(partialWithReading, /TEMP-FICT/);
    assert.match(partialWithReading, /0[.]0 °C/);

    const partialWithoutReading = await render([{ hive_id: 'FICT' }, { temperature: 24 }]);
    assert.match(partialWithoutReading, /Niepełne dane z kolektora/);
    assert.match(partialWithoutReading, /w odebranej części danych/);

    assert.doesNotMatch(await render({ hives: { FICT: { temp: 0 } } }), /Niepełne dane/);
    assert.doesNotMatch(await render(null), /Niepełne dane/);
}]);

tests.push(['hive details distinguish missing from not received', async () => {
    const missing = async fixture => {
        sandbox.apiFixture = fixture;
        await vm.runInContext('fetchHiveData()', sandbox);
        sandbox.lastAlert = '';
        vm.runInContext("viewHiveDetails('UNLISTED')", sandbox);
        return sandbox.lastAlert;
    };
    assert.match(await missing(null), /Nie można sprawdzić ula.*dane z kolektora są niedostępne/);
    assert.match(
        await missing({ hives: { FICT: { temp: 0 }, INVALID: null } }),
        /Nie odebrano danych ula.*odpowiedź kolektora jest niepełna/,
    );
    vm.runInContext("viewHiveDetails('FICT')", sandbox);
    assert.match(detailsContent.innerHTML, /Szczegóły ula FICT/);
    assert.match(detailsContent.innerHTML, /0[.]0/);
    assert.equal(await missing({ hives: { FICT: { temp: 0 } } }), 'Nie znaleziono ula UNLISTED');
}]);

tests.push(['sensor headers describe the value, hive status and hive record time in row order', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const section = html.split('<div id="sensors"', 2)[1].split('<tbody id="sensorsTable"', 1)[0];
    const headers = [...section.matchAll(/<th scope="col">([^<]+)<\/th>/g)].map(([,label]) => label);
    assert.deepEqual(headers, ['ID', 'Typ', 'Ul', 'Wartość', 'Status ula', 'Czas rekordu ula']);

    sandbox.hivesFixture = [{ hive_id: 'TEST', temperature: 0, timestamp: null, is_online: false }];
    vm.runInContext('AppState.hives = hivesFixture; AppState.hiveSnapshotPartial = false; renderSensorsTable()', sandbox);
    const body = elements.sensorsTable.innerHTML;
    assert.deepEqual([...body.matchAll(/<th scope="row">(.*?)<\/th>/g)].map(([,cell]) => cell),
        ['TEMP-TEST']);
    const cells = [...body.matchAll(/<td>(.*?)<\/td>/g)].map(([,cell]) => cell);
    assert.equal(cells.length, headers.length - 1);
    assert.equal(cells[2], '0.0 °C');
    assert.match(cells[3], /OFFLINE/);
    assert.equal(cells[4], 'Brak znacznika czasu');

    vm.runInContext("viewHiveDetails('TEST')", sandbox);
    assert.match(detailsContent.innerHTML, /Czas rekordu ula:<\/label>/);
    vm.runInContext('AppState.hives = []; AppState.hiveSnapshotAvailable = true; renderSensorsTable()', sandbox);
    assert.doesNotMatch(elements.sensorsTable.innerHTML, /scope="row"/);
    assert.match(elements.sensorsTable.innerHTML, /<td colspan="6"/);
}]);

tests.push(['unknown connectivity is not presented as confirmed offline in any view', async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const fixture of [
        { hives: { FICT: { temp: 24, online: true }, OFF: { temp: 20, online: false } } },
        [{ hive_id: 'FICT', temperature: 24, timestamp: now }, { hive_id: 'OFF', temperature: 20, is_online: false }]
    ]) {
        sandbox.apiFixture = fixture;
        await vm.runInContext('fetchHiveData();', sandbox);
        vm.runInContext("renderDashboard(); renderSensorsTable(); viewHiveDetails('FICT');", sandbox);
        assert.match(elements.hiveCards.innerHTML, /NIEPOTWIERDZONY/);
        assert.match(elements.sensorsTable.innerHTML, /NIEPOTWIERDZONY/);
        assert.match(detailsContent.innerHTML, /NIEPOTWIERDZONY/);
        assert.doesNotMatch(detailsContent.innerHTML, />\s*OFFLINE\s*</);
        assert.equal(elements.onlineHives.textContent, 0);
        vm.runInContext("viewHiveDetails('OFF')", sandbox);
        assert.match(detailsContent.innerHTML, />\s*OFFLINE\s*</);
    }
}]);

tests.push(['existing hive details disclose partial collector coverage and clear it after recovery', async () => {
    const rendered = async fixture => {
        sandbox.apiFixture = fixture;
        await vm.runInContext('fetchHiveData()', sandbox);
        vm.runInContext("viewHiveDetails('FICT')", sandbox);
        return detailsContent.innerHTML;
    };

    for (const [partial, complete] of [
        [{ hives: { FICT: { temp: 0 }, BAD: null } }, { hives: { FICT: { temp: 0 } } }],
        [[{ hive_id: 'FICT', temperature: 0 }, {}], [{ hive_id: 'FICT', temperature: 0 }]],
    ]) {
        const first = await rendered(partial);
        assert.match(first, /Niepełna odpowiedź kolektora/);
        assert.match(first, /innych uli/);
        assert.match(first, /0[.]0/);
        const second = await rendered(complete);
        assert.doesNotMatch(second, /Niepełna odpowiedź kolektora/);
        assert.match(second, /0[.]0/);
    }
}]);

tests.push(['hive details fallback preserves coverage and verified zero', async () => {
    const modal = elements.hiveDetailsModal;
    delete elements.hiveDetailsModal;
    try {
        for (const [fixture, isPartial] of [
            [{ hives: { FICT: { temp: 0 }, INVALID: null } }, true],
            [{ hives: { FICT: { temp: 0 } } }, false]
        ]) {
            sandbox.apiFixture = fixture;
            await vm.runInContext('fetchHiveData()', sandbox);
            vm.runInContext("viewHiveDetails('FICT')", sandbox);
            assert.match(sandbox.lastAlert, /Temp=0[.]0 °C/);
            assert.equal(sandbox.lastAlert.includes('Niepełna odpowiedź kolektora'), isPartial);
        }
    } finally {
        elements.hiveDetailsModal = modal;
    }
}]);

tests.push(['summary explains partial aggregation and clears warning after a complete response', async () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    assert.match(html, /id="summaryCoverage" role="status"/);
    const refresh = async fixture => {
        sandbox.apiFixture = fixture;
        await vm.runInContext('fetchHiveData()', sandbox);
        vm.runInContext('updateSummaryMetrics()', sandbox);
    };
    await refresh({ hives: { FICT: { temp: 0 }, INVALID: null } });
    assert.match(elements.summaryCoverage.textContent, /tylko odebrane rekordy/);
    assert.equal(elements.avgTemp.textContent, '0.0');
    await refresh({ hives: {} });
    assert.equal(elements.summaryCoverage.textContent, 'Kolektor nie zwrócił żadnego ula.');
    assert.doesNotMatch(elements.summaryCoverage.textContent, /tylko odebrane rekordy/);
    assert.equal(elements.totalHives.textContent, 0);
    await refresh(null);
    assert.match(elements.summaryCoverage.textContent, /nie odebrano/i);
    assert.equal(elements.totalHives.textContent, '--');
}]);

tests.push(['summary distinguishes zero verified online from an unconfirmed connection', async () => {
    const refresh = async fixture => {
        sandbox.apiFixture = fixture;
        await vm.runInContext('fetchHiveData()', sandbox);
        vm.runInContext('updateSummaryMetrics()', sandbox);
    };
    await refresh({ hives: { FICT: { temp: 0, online: true }, OFF: { online: false }, BAD: null } });
    assert.equal(elements.onlineHives.textContent, 0);
    assert.match(elements.summaryCoverage.textContent, /tylko odebrane rekordy/);
    assert.match(elements.summaryCoverage.textContent, /Ule bez potwierdzonego statusu: 1/);
    await refresh({ hives: { FICT: { temp: 0, online: false, last_seen: Math.floor(Date.now() / 1000) - 10 } } });
    assert.equal(elements.onlineHives.textContent, 0);
    assert.match(elements.summaryCoverage.textContent, /wilgotność: 0\/1; waga: 0\/1/);
}]);

tests.push(['summary discloses measurement coverage even when every hive record arrived', async () => {
    const refresh = async hives => {
        sandbox.apiFixture = { hives };
        await vm.runInContext('fetchHiveData()', sandbox);
        vm.runInContext('updateSummaryMetrics()', sandbox);
    };
    await refresh({
        BOTH: { temp: 0, hum: 0, weight: 0, online: false },
        HUM: { hum: 40, online: false },
        NONE: { temp: null, hum: 120, online: false },
    });
    const text = elements.summaryCoverage.textContent;
    assert.doesNotMatch(text, /tylko odebrane rekordy/);
    assert.ok(text.includes('temperatura (średnia i alerty): 1/3'));
    assert.ok(text.includes('wilgotność: 2/3'));
    assert.ok(text.includes('waga: 1/3'));
    assert.equal(elements.avgTemp.textContent, '0.0');
    assert.equal(elements.avgHumidity.textContent, '20.0');
    assert.equal(elements.totalWeight.textContent, '0.00');
    assert.equal(elements.alertsCount.textContent, 0);

    const last_seen = Math.floor(Date.now() / 1000) - 10;
    await refresh({ BOTH: { temp: 0, hum: 0, weight: 0, online: false, last_seen },
        ALSO: { temp: 5, hum: 20, weight: 2, online: false, last_seen } });
    assert.equal(elements.summaryCoverage.textContent, '');
    assert.equal(elements.totalWeight.textContent, '2.00');
    await refresh({ NONE: { online: false } });
    assert.match(elements.summaryCoverage.textContent, /Brak pomiarów temperatury, wilgotności i wagi/);
    assert.equal(elements.avgTemp.textContent, '--');
    assert.equal(elements.alertsCount.textContent, '--');
}]);

tests.push(['sensor table and details identify future record timestamps without changing readings', async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const [seconds, future] of [[now + 3600, true], [now - 15, false], [null, false]]) {
        sandbox.apiFixture = { hives: { FICT: { temp: 0, online: true, last_seen: seconds } } };
        await vm.runInContext('fetchHiveData()', sandbox);
        vm.runInContext("renderSensorsTable(); viewHiveDetails('FICT');", sandbox);
        for (const html of [elements.sensorsTable.innerHTML, detailsContent.innerHTML]) {
            assert.match(html, /0[.]0/);
            if (future) assert.match(html, /znacznik z przyszłości/);
            else assert.doesNotMatch(html, /znacznik z przyszłości/);
            if (seconds === null) assert.match(html, /Brak znacznika czasu/);
        }
        for (const html of [elements.sensorsTable.innerHTML, detailsContent.innerHTML]) {
            if (seconds === null) assert.doesNotMatch(html, /<time\b/);
            else {
                const iso = new Date(seconds * 1000).toISOString();
                assert.ok(html.includes('<time datetime="' + iso + '">'));
            }
        }
        if (future) assert.match(detailsContent.innerHTML, /NIEPOTWIERDZONY/);
        if (!future && seconds !== null) assert.match(detailsContent.innerHTML, /ONLINE/);
    }
}]);

tests.push(['dashboard distinguishes observed, future and missing record timestamps', () => {
    const now = Math.floor(Date.now() / 1000);
    const past = card({ timestamp: now - 60, temperature: 0 });
    assert.match(past, /Znacznik rekordu:/);
    assert.ok(past.includes('<time datetime="' + new Date((now - 60) * 1000).toISOString() + '">'));
    assert.doesNotMatch(past, /znacznik z przyszłości|Brak znacznika czasu/);
    const future = card({ timestamp: now + 3600, temperature: 0 });
    assert.match(future, /znacznik z przyszłości/);
    assert.match(future, /class="metric-value">0\.0</);
    const missing = card({ timestamp: null });
    assert.match(missing, /Brak znacznika czasu/);
    assert.doesNotMatch(missing, /<time\b/);
}]);

tests.push(['details fallback retains the hive record time and connection status', async () => {
    const modal = elements.hiveDetailsModal;
    try {
        elements.hiveDetailsModal = null;
        const now = Math.floor(Date.now() / 1000);
        const rows = [
            [now - 15, 'ONLINE', null],
            [now + 3600, 'NIEPOTWIERDZONY', 'znacznik z przyszłości'],
            [null, 'NIEPOTWIERDZONY', 'Brak znacznika czasu'],
        ];
        for (const [last_seen, status, label] of rows) {
            sandbox.apiFixture = { hives: { FICT: { temp: 0, last_seen, online: true } } };
            await vm.runInContext('fetchHiveData()', sandbox);
            vm.runInContext("viewHiveDetails('FICT')", sandbox);
            assert.ok(sandbox.lastAlert.includes('Status ula: ' + status));
            assert.ok(sandbox.lastAlert.includes('Czas rekordu ula: '));
            if (label) assert.ok(sandbox.lastAlert.includes(label));
            else assert.doesNotMatch(sandbox.lastAlert, /znacznik z przyszłości|Brak znacznika czasu/);
            assert.match(sandbox.lastAlert, /Temp=0[.]0 °C/);
        }
    } finally {
        elements.hiveDetailsModal = modal;
    }
}]);

tests.push(['details fallback preserves the same verified battery reading as the modal', async () => {
    const modal = elements.hiveDetailsModal;
    try {
        for (const [bat, expected] of [[0, '0%'], [100, '100%'], [25.75, '25.75%'], [null, '--'], [101, '--']]) {
            sandbox.apiFixture = { hives: { FICT: { bat, online: false } } };
            await vm.runInContext('fetchHiveData()', sandbox);
            elements.hiveDetailsModal = modal;
            vm.runInContext("viewHiveDetails('FICT')", sandbox);
            const htmlValue = expected === '--' ? '--' : expected.slice(0, -1);
            assert.ok(detailsContent.innerHTML.includes('>' + htmlValue + '</div>'));
            elements.hiveDetailsModal = null;
            vm.runInContext("viewHiveDetails('FICT')", sandbox);
            assert.ok(sandbox.lastAlert.split('\n').includes('Bateria: ' + expected));
        }
    } finally {
        elements.hiveDetailsModal = modal;
    }
}]);

tests.push(['text details expose verified motion without treating missing data as no motion', async () => {
    const modal = elements.hiveDetailsModal;
    try {
        elements.hiveDetailsModal = null;
        for (const [motion, expected] of [[false, 'NIE'], [0, 'NIE'], [1, 'TAK'], [true, 'TAK'], [null, '--'], ['false', '--']]) {
            sandbox.apiFixture = { hives: { FICT: { motion, online: false } } };
            await vm.runInContext('fetchHiveData()', sandbox);
            vm.runInContext("viewHiveDetails('FICT')", sandbox);
            assert.ok(sandbox.lastAlert.split('\n').includes('Ruch: ' + expected));
        }
    } finally {
        elements.hiveDetailsModal = modal;
    }
}]);


tests.push(['text details preserve reported VOC index without presenting it as CO2', async () => {
    const modal = elements.hiveDetailsModal;
    try {
        for (const [voc_idx, expected] of [[0, '0'], [112.5, '112.5'], [null, '--'], ['brak', '--']]) {
            sandbox.apiFixture = { hives: { FICT: { voc: voc_idx, online: false } } };
            await vm.runInContext('fetchHiveData()', sandbox);
            elements.hiveDetailsModal = modal;
            vm.runInContext("viewHiveDetails('FICT')", sandbox);
            if (expected !== '--') assert.ok(detailsContent.innerHTML.includes('VOC: ' + expected + '<'));
            elements.hiveDetailsModal = null;
            vm.runInContext("viewHiveDetails('FICT')", sandbox);
            assert.ok(sandbox.lastAlert.split('\n').includes('Indeks VOC: ' + expected));
            assert.doesNotMatch(sandbox.lastAlert, /ppm|CO₂|eCO2/);
        }
    } finally {
        elements.hiveDetailsModal = modal;
    }
}]);

tests.push(['text details distinguish audio frequency and swarm estimate when either sample is missing', async () => {
    const modal = elements.hiveDetailsModal;
    try {
        for (const [freq, swarm_prob, frequency, swarm] of [
            [25.75, 0, '25.75 Hz', '0.0%'],
            [null, 0.125, '--', '12.5%'],
            [0.25, null, '0.25 Hz', '--'],
            [0, 1.5, '--', '--'],
        ]) {
            sandbox.apiFixture = { hives: { FICT: { audio: { freq, swarm_prob } } } };
            await vm.runInContext('fetchHiveData()', sandbox);
            elements.hiveDetailsModal = modal;
            vm.runInContext("viewHiveDetails('FICT')", sandbox);
            if (frequency !== '--') assert.ok(detailsContent.innerHTML.includes('Audio: ' + frequency + '<'));
            if (swarm !== '--') assert.ok(detailsContent.innerHTML.includes('Rojenie: ' + swarm + '<'));
            elements.hiveDetailsModal = null;
            vm.runInContext("viewHiveDetails('FICT')", sandbox);
            const lines = sandbox.lastAlert.split('\n');
            assert.ok(lines.includes('Częstotliwość dźwięku: ' + frequency));
            assert.ok(lines.includes('Szacunek rojenia: ' + swarm));
        }
    } finally {
        elements.hiveDetailsModal = modal;
    }
}]);

tests.push(['connection panel preserves the observed reason when the collector is unavailable', async () => {
    const originalFetch = sandbox.fetch;
    const previousDataStatus = vm.runInContext('AppState.isConnected', sandbox);
    elements.collectorStatus = { style: {} };
    elements.connectionProgress = { style: {} };
    const fixtures = [
        [async () => ({ ok: true, json: async () => ({ collector: 'disconnected' }) }),
         'API działa, kolektor jest odłączony'],
        [async () => ({ ok: false, status: 503, json: async () => ({ collector: 'disconnected' }) }),
         'Usługa API jest niedostępna'],
        [async () => ({ ok: true, json: async () => ({ collector: 'connected', mode: 'demo' }) }),
         'API odpowiada, połączenie z kolektorem niepotwierdzone'],
        [async () => ({ ok: true, json: async () => { throw new SyntaxError('invalid fixture'); } }),
         'API odpowiedziało, ale nie udało się odczytać stanu kolektora'],
        ...[null, [], 'not a health record'].map(data => [
            async () => ({ ok: true, json: async () => data }),
            'API odpowiedziało, ale nie udało się odczytać stanu kolektora',
        ]),
        [async () => { throw new Error('test offline'); }, 'Brak połączenia z kolektorem'],
    ];
    try {
        for (const [fetch, expected] of fixtures) {
            sandbox.fetch = fetch;
            assert.equal(await vm.runInContext('checkCollectorConnection()', sandbox), false);
            assert.ok(elements.collectorStatus.textContent.includes(expected));
            assert.equal(vm.runInContext('AppState.isConnected', sandbox), previousDataStatus);
            assert.equal(elements.connectionProgress.style.width, '30%');
        }
    } finally {
        sandbox.fetch = originalFetch;
        delete elements.collectorStatus;
        delete elements.connectionProgress;
    }
}]);

tests.push(['late health response does not misreport a successful hive snapshot', async () => {
    const originalFetch = sandbox.fetch;
    elements.collectorStatus = { style: {} };
    elements.connectionProgress = { style: {} };
    elements.connectionStatus = { style: {}, classList: { toggle() {} } };
    elements.statusText = {};
    let releaseHealth;
    const health = new Promise(resolve => { releaseHealth = resolve; });
    try {
        sandbox.fetch = url => url.includes('endpoint=health')
            ? health : Promise.resolve({ ok: true, json: async () => [] });
        const pending = vm.runInContext('checkCollectorConnection()', sandbox);
        await vm.runInContext('fetchHiveData()', sandbox);
        assert.equal(vm.runInContext('AppState.hiveSnapshotAvailable', sandbox), true);
        const snapshotLabel = elements.statusText.textContent;
        releaseHealth({ ok: true, json: async () => ({ collector: 'disconnected' }) });
        await pending;
        assert.match(elements.collectorStatus.textContent, /kolektor jest odłączony/);
        assert.equal(elements.statusText.textContent, snapshotLabel);
        assert.equal(vm.runInContext('AppState.isConnected', sandbox), true);
    } finally {
        sandbox.fetch = originalFetch;
        for (const id of ['collectorStatus', 'connectionProgress', 'connectionStatus', 'statusText']) {
            delete elements[id];
        }
    }
}]);

tests.push(['successful health response does not hide a failure to load hive data', async () => {
    const originalFetch = sandbox.fetch;
    elements.collectorStatus = { style: {} };
    elements.connectionProgress = { style: {} };
    elements.connectionStatus = { style: {}, classList: { toggle() {} } };
    elements.statusText = {};
    try {
        sandbox.fetch = async url => url.includes('endpoint=health')
            ? { ok: true, json: async () => ({ collector: 'connected', mode: 'live' }) }
            : { ok: false, status: 503, statusText: 'Unavailable' };
        await vm.runInContext('fetchHiveData()', sandbox);
        const snapshotLabel = elements.statusText.textContent;
        assert.equal(await vm.runInContext('checkCollectorConnection()', sandbox), true);
        assert.match(elements.collectorStatus.textContent, /Połączono z kolektorem/);
        assert.equal(elements.statusText.textContent, snapshotLabel);
        assert.equal(vm.runInContext('AppState.hiveSnapshotAvailable', sandbox), false);
    } finally {
        sandbox.fetch = originalFetch;
        for (const id of ['collectorStatus', 'connectionProgress', 'connectionStatus', 'statusText']) {
            delete elements[id];
        }
    }
}]);

tests.push(['read-only dashboard starts polling and loads a real snapshot without obsolete selectors', async () => {
    let ready;
    const intervals = [];
    const requested = [];
    const header = { style: {}, classList: { toggle() {} } };
    const status = {};
    const panel = { style: {} };
    const nodes = {
        connectionStatus: header, statusText: status, collectorStatus: panel,
        connectionProgress: { style: {} }, hiveCards: { innerHTML: '' },
    };
    const scope = vm.createContext({
        console, AbortSignal, performance,
        localStorage: { getItem() { return null; } },
        setInterval(fn, delay) { intervals.push([fn, delay]); return intervals.length; },
        fetch: async url => {
            requested.push(url);
            return { ok: true, json: async () => url.includes('endpoint=hives')
                ? [{ hive_id: 'FICT', temperature: 24 }]
                : { collector: 'connected', mode: 'live' } };
        },
        document: {
            addEventListener(name, fn) { if (name === 'DOMContentLoaded') ready = fn; },
            querySelectorAll() { return []; },
            getElementById(id) { return nodes[id] ?? null; },
        },
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8'), scope);
    assert.equal(typeof ready, 'function');
    assert.doesNotThrow(ready);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(intervals.length, 2);
    assert.equal(requested.filter(url => url.includes('endpoint=health')).length, 1);
    assert.equal(requested.filter(url => url.includes('endpoint=hives')).length, 1);
    assert.match(status.textContent, /Odebrano dane uli/);
    assert.match(panel.textContent, /Połączono z kolektorem/);
    assert.match(nodes.hiveCards.innerHTML, /FICT/);
}]);

tests.push(['next refresh updates collector recovery without delaying the hive snapshot', async () => {
    const originalFetch = sandbox.fetch;
    elements.collectorStatus = { style: {} };
    elements.connectionProgress = { style: {} };
    elements.connectionStatus = { style: {}, classList: { toggle() {} } };
    elements.statusText = {};
    let healthCalls = 0, snapshotCalls = 0, release;
    const pendingHealth = new Promise(resolve => { release = resolve; });
    const good = value => ({ ok: true, json: async () => value });
    try {
        sandbox.fetch = async url => {
            if (url.includes('endpoint=health')) {
                return ++healthCalls === 1 ? good({ collector: 'disconnected' }) : pendingHealth;
            }
            snapshotCalls++;
            return good([{ hive_id: 'FICT', temperature: 24 }]);
        };
        await vm.runInContext('refreshAllData()', sandbox);
        assert.equal(healthCalls, 1);
        assert.match(elements.collectorStatus.textContent, /kolektor jest odłączony/);
        const refresh = vm.runInContext('refreshAllData()', sandbox);
        await new Promise(resolve => setImmediate(resolve));
        assert.match(elements.statusText.textContent, /Odebrano dane uli/);
        assert.equal(snapshotCalls, 2);
        await vm.runInContext('refreshAllData()', sandbox);
        assert.equal(healthCalls, 2);
        assert.equal(snapshotCalls, 2);
        release(good({ collector: 'connected', mode: 'live' }));
        await refresh;
        assert.match(elements.collectorStatus.textContent, /Połączono z kolektorem/);
        assert.equal(vm.runInContext('AppState.isRefreshing', sandbox), false);
    } finally {
        release(good({ collector: 'disconnected' }));
        sandbox.fetch = originalFetch;
        for (const id of ['collectorStatus', 'connectionProgress', 'connectionStatus', 'statusText']) {
            delete elements[id];
        }
    }
}]);

tests.push(['keyed snapshots normalize hive identity and exclude ambiguous duplicates', async () => {
    const fetch = sandbox.fetch;
    try {
        sandbox.fetch = async () => ({
            ok: true, json: async () => ({
                hives: { FICT: { temp: 20 }, ' FICT ': { temp: 23 }, ' UNIQUE ': { temp: 21 } }
            })
        });
        const rows = await vm.runInContext('fetchHiveData()', sandbox);
        assert.deepEqual(Array.from(rows, row => row.hive_id), ['UNIQUE']);
        assert.equal(rows[0].temperature, 21);
        assert.equal(vm.runInContext('AppState.hiveSnapshotPartial', sandbox), true);
        vm.runInContext('renderDashboard()', sandbox);
        assert.match(elements.hiveCards.innerHTML, /Niepełne dane/);
        assert.match(elements.hiveCards.innerHTML, /UNIQUE/);
        assert.doesNotMatch(elements.hiveCards.innerHTML, /FICT/);
    } finally {
        sandbox.fetch = fetch;
    }
}]);

tests.push(['countdown follows elapsed time when display ticks are delayed', () => {
    let now = 1000, sequence = 0;
    const intervals = new Map(), label = { textContent: '' };
    const scope = vm.createContext({
        console,
        performance: { now: () => now },
        document: {
            addEventListener() {},
            getElementById(id) { return id === 'refreshTimer' ? label : null; },
        },
        setInterval(fn, delay) {
            const id = ++sequence;
            intervals.set(id, { fn, delay });
            return id;
        },
        clearInterval(id) { intervals.delete(id); },
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8'), scope);
    vm.runInContext('let refreshCalls = 0; refreshAllData = () => { refreshCalls++; }; startAutoRefresh()', scope);
    const tick = [...intervals.values()].find(entry => entry.delay === 1000).fn;
    const refresh = [...intervals.values()].find(entry => entry.delay === 10000).fn;
    now = 9100;
    tick();
    assert.equal(label.textContent, 'Odświeżanie za: 2s');
    now = 12100;
    tick();
    assert.equal(label.textContent, 'Odświeżanie za: 0s');
    assert.equal(vm.runInContext('refreshCalls', scope), 0);
    refresh();
    assert.equal(vm.runInContext('refreshCalls', scope), 1);
    assert.equal(label.textContent, 'Odświeżanie za: 10s');
    vm.runInContext('stopAutoRefresh()', scope);
    assert.equal(intervals.size, 0);
    assert.equal(label.textContent, 'Automatyczne odświeżanie nieaktywne');
    const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    assert.match(html, /id="refreshTimer">Automatyczne odświeżanie nieaktywne<\/span>/);
    tick();
    assert.equal(label.textContent, 'Automatyczne odświeżanie nieaktywne');
    vm.runInContext('startAutoRefresh()', scope);
    assert.equal(label.textContent, 'Odświeżanie za: 10s');
}]);

tests.push(['countdown does not rewrite a stable label or flash inactive on restart', () => {
    const intervals = new Map(), writes = [];
    let now = 1000, sequence = 0, value = 'Automatyczne odświeżanie nieaktywne';
    const label = {
        get textContent() { return value; },
        set textContent(text) { writes.push(text); value = text; },
    };
    const scope = vm.createContext({
        console,
        performance: { now: () => now },
        document: {
            addEventListener() {},
            getElementById(id) { return id === 'refreshTimer' ? label : null; },
        },
        setInterval(fn, delay) {
            const id = ++sequence;
            intervals.set(id, { fn, delay });
            return id;
        },
        clearInterval(id) { intervals.delete(id); },
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8'), scope);
    vm.runInContext('startAutoRefresh(); renderRefreshCountdown(); startAutoRefresh()', scope);
    assert.deepEqual(writes, ['Odświeżanie za: 10s']);
    assert.equal(intervals.size, 2);
    now = 2100;
    vm.runInContext('renderRefreshCountdown(); renderRefreshCountdown(); CONFIG.refreshInterval = 5000; startAutoRefresh()', scope);
    assert.deepEqual(writes, ['Odświeżanie za: 10s', 'Odświeżanie za: 9s', 'Odświeżanie za: 5s']);
    assert.equal(intervals.size, 2);
    vm.runInContext('stopAutoRefresh(); stopAutoRefresh(); renderRefreshCountdown()', scope);
    assert.equal(intervals.size, 0);
    assert.equal(writes.length, 4);
    assert.equal(writes[3], 'Automatyczne odświeżanie nieaktywne');
}]);

tests.push(['header keeps the last successful hive-list read after a failed poll', async () => {
    const original = sandbox.fetch;
    const attributes = new Map();
    const label = { textContent: '' };
    const time = { textContent: '', hidden: false,
        getAttribute(name) { return attributes.get(name) ?? null; },
        setAttribute(name, value) { attributes.set(name, value); },
        removeAttribute(name) { attributes.delete(name); },
    };
    elements.hiveSnapshotReadTime = label;
    elements.hiveSnapshotReadDate = time;
    elements.statusText = {};
    elements.connectionStatus = { style: {}, classList: { toggle() {} } };
    try {
        vm.runInContext('AppState.lastHiveSnapshotReadAt = null; updateConnectionStatus(false)', sandbox);
        assert.match(label.textContent, /Nie odebrano jeszcze listy uli nadającej się do odczytu/);
        assert.equal(time.hidden, true);
        assert.equal(time.textContent, '');
        assert.equal(attributes.has('datetime'), false);
        sandbox.fetch = async () => ({ ok: true, json: async () => [] });
        await vm.runInContext('fetchHiveData()', sandbox);
        const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
        assert.match(html, /id="hiveSnapshotReadTime"/);
        const first = label.textContent;
        const readAt = vm.runInContext('AppState.lastHiveSnapshotReadAt', sandbox);
        assert.match(first, /Ostatnia lista uli nadająca się do odczytu:/);
        assert.match(html, /<time id="hiveSnapshotReadDate" hidden><\/time>/);
        assert.equal(time.hidden, false);
        assert.equal(attributes.get('datetime'), readAt.toISOString());
        assert.equal(time.textContent, readAt.toLocaleString('pl-PL'));
        assert.match(elements.statusText.textContent, /Kolektor odpowiada: brak uli na liście/);
        sandbox.fetch = async () => ({ ok: true, json: async () => ({ hives: { FICT: null } }) });
        await vm.runInContext('fetchHiveData()', sandbox);
        assert.equal(elements.statusText.textContent, 'Nie udało się odczytać żadnego rekordu ula');
        assert.equal(label.textContent, first);
        assert.equal(attributes.get('datetime'), readAt.toISOString());
        assert.equal(vm.runInContext('AppState.lastHiveSnapshotReadAt', sandbox), readAt);
        sandbox.fetch = async () => ({ ok: false, status: 503, statusText: 'synthetic' });
        await vm.runInContext('refreshAllData()', sandbox);
        assert.match(elements.statusText.textContent, /Dane uli niedostępne/);
        assert.equal(label.textContent, first);
        assert.equal(attributes.get('datetime'), readAt.toISOString());
        assert.equal(time.textContent, readAt.toLocaleString('pl-PL'));
        assert.equal(vm.runInContext('AppState.lastHiveSnapshotReadAt', sandbox), readAt);
    } finally {
        sandbox.fetch = original;
        delete elements.hiveSnapshotReadTime;
        delete elements.hiveSnapshotReadDate;
        delete elements.statusText;
        delete elements.connectionStatus;
    }
}]);


tests.push(['summary discloses old samples without dropping their last known values', async () => {
    const now = Math.floor(Date.now() / 1000);
    const refresh = async hives => {
        sandbox.apiFixture = { hives };
        await vm.runInContext('fetchHiveData()', sandbox);
        vm.runInContext('updateSummaryMetrics()', sandbox);
    };
    await refresh({
        OLD: { temp: 40, online: false, last_seen: now - 120 },
        FRESH: { temp: 20, hum: 44, online: true, last_seen: now - 10 },
        EMPTY: { online: false, last_seen: now - 3600 },
    });
    assert.match(elements.summaryCoverage.textContent, /Starsze odczyty w podsumowaniu \(liczba uli\): 1\./);
    assert.match(elements.summaryCoverage.textContent, /starsze odczyty temperatury \(liczba uli\): 1\./);
    assert.equal(elements.avgTemp.textContent, '30.0');
    assert.equal(elements.alertsCount.textContent, 1);
    await refresh({
        OLD: { temp: 40, online: true, last_seen: now - 10 },
        EMPTY: { online: false, last_seen: now - 3600 },
    });
    assert.doesNotMatch(elements.summaryCoverage.textContent, /Starsze odczyty/);
}]);


tests.push(['old record timestamps are labelled for the specific hive across views', async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const [last_seen, expected] of [[now - 120, true], [now - 10, false]]) {
        sandbox.apiFixture = { hives: { FICT: { temp: 0, online: true, last_seen } } };
        await vm.runInContext('fetchHiveData()', sandbox);
        vm.runInContext("renderDashboard(); renderSensorsTable(); viewHiveDetails('FICT');", sandbox);
        for (const html of [elements.hiveCards.innerHTML, elements.sensorsTable.innerHTML, detailsContent.innerHTML]) {
            assert.match(html, /0[.]0/);
            assert.equal(html.includes('(starszy odczyt)'), expected);
        }
    }
}]);

tests.push(['summary distinguishes unknown sample times from old records', async () => {
    const now = Math.floor(Date.now() / 1000);
    sandbox.apiFixture = { hives: {
        NONE: { temp: 0, online: false },
        FUTURE: { hum: 42, online: true, last_seen: now + 3600 },
        OLD: { temp: 30, online: false, last_seen: now - 120 },
        EMPTY: { online: false },
    } };
    await vm.runInContext('fetchHiveData()', sandbox);
    vm.runInContext('updateSummaryMetrics()', sandbox);
    assert.match(elements.summaryCoverage.textContent, /Odczyty bez wiarygodnego czasu w podsumowaniu .*: 2[.]/);
    assert.match(elements.summaryCoverage.textContent, /Starsze odczyty w podsumowaniu .*: 1[.]/);
    assert.equal(elements.avgTemp.textContent, '15.0');
    assert.equal(elements.avgHumidity.textContent, '42.0');

    sandbox.apiFixture = { hives: { FRESH: { temp: 0, online: true, last_seen: now - 10 } } };
    await vm.runInContext('fetchHiveData()', sandbox);
    vm.runInContext('updateSummaryMetrics()', sandbox);
    assert.doesNotMatch(elements.summaryCoverage.textContent, /bez wiarygodnego czasu/);
    assert.equal(elements.avgTemp.textContent, '0.0');
}]);

tests.push(['summary does not claim zero before the first collector response', async () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    for (const id of ['totalHives', 'onlineHives', 'avgTemp', 'avgHumidity',
        'totalWeight', 'alertsCount']) {
        assert.match(html, new RegExp('id="' + id + '">--</div>'));
    }
    assert.match(html, /id="summaryCoverage" role="status">Oczekiwanie na dane kolektora/);
    sandbox.apiFixture = { hives: {} };
    await vm.runInContext('fetchHiveData()', sandbox);
    vm.runInContext('updateSummaryMetrics()', sandbox);
    assert.equal(elements.totalHives.textContent, 0);
    assert.equal(elements.onlineHives.textContent, 0);
    assert.equal(elements.alertsCount.textContent, '--');
    assert.doesNotMatch(elements.summaryCoverage.textContent, /Oczekiwanie/);
}]);

tests.push(['alert summary labels temperature inputs without a reliable sample time', async () => {
    const now = Math.floor(Date.now() / 1000);
    sandbox.apiFixture = { hives: {
        TEMP: { temp: 40, online: false },
        HUM_ONLY: { hum: 45, online: true, last_seen: now + 60 },
        FRESH: { temp: 20, online: true, last_seen: now - 10 },
    } };
    await vm.runInContext('fetchHiveData()', sandbox);
    vm.runInContext('updateSummaryMetrics()', sandbox);
    assert.match(elements.summaryCoverage.textContent, /Alerty uwzględniają temperatury bez wiarygodnego czasu .*: 1[.]/);
    assert.match(elements.summaryCoverage.textContent, /Odczyty bez wiarygodnego czasu w podsumowaniu .*: 2[.]/);
    assert.equal(elements.alertsCount.textContent, 1);
    sandbox.apiFixture = { hives: {
        HUM_ONLY: { hum: 45, online: true, last_seen: now + 60 },
        FRESH: { temp: 0, online: true, last_seen: now - 10 },
    } };
    await vm.runInContext('fetchHiveData()', sandbox);
    vm.runInContext('updateSummaryMetrics()', sandbox);
    assert.doesNotMatch(elements.summaryCoverage.textContent, /Alerty uwzględniają temperatury bez wiarygodnego czasu/);
    assert.equal(elements.alertsCount.textContent, 0);
}]);

tests.push(['uncertain temperature inputs are distinguished from triggered alerts', async () => {
    const now = Math.floor(Date.now() / 1000);
    sandbox.apiFixture = { hives: {
        OLD_HOT: { temp: 45, online: true, last_seen: now - 120 },
        UNKNOWN_HOT: { temp: 40, online: true },
        UNKNOWN_COOL: { temp: 20, online: true },
        FRESH: { temp: 25, online: true, last_seen: now - 10 },
    } };
    await vm.runInContext('fetchHiveData()', sandbox);
    vm.runInContext('updateSummaryMetrics()', sandbox);
    assert.match(elements.summaryCoverage.textContent, /Z tych temperatur próg przekracza: 1 z 2\./);
    assert.equal(elements.alertsCount.textContent, 2);
}]);


tests.push(['older alert inputs distinguish values that exceed or equal the threshold', async () => {
    const now = Math.floor(Date.now() / 1000);
    sandbox.apiFixture = { hives: {
        OLD_HIGH: { temp: 43, online: false, last_seen: now - 120 },
        OLD_AT_LIMIT: { temp: 35, online: false, last_seen: now - 130 },
        OLD_WEIGHT: { weight: 5, online: false, last_seen: now - 140 },
        NEW_HIGH: { temp: 43, online: true, last_seen: now - 10 },
    } };
    await vm.runInContext('fetchHiveData()', sandbox);
    vm.runInContext('updateSummaryMetrics()', sandbox);
    assert.match(elements.summaryCoverage.textContent, /Wśród starszych temperatur próg przekracza: 1 z 2\./);
    assert.equal(elements.alertsCount.textContent, 2);
    sandbox.apiFixture = { hives: { FRESH: { temp: 20, online: true, last_seen: now - 5 } } };
    await vm.runInContext('fetchHiveData()', sandbox);
    vm.runInContext('updateSummaryMetrics()', sandbox);
    assert.doesNotMatch(elements.summaryCoverage.textContent, /Wśród starszych temperatur/);
}]);


tests.push(['sensor table waits for the first collector result before showing an error', async () => {
    vm.runInContext('loadDemoData(); renderSensorsTable();', sandbox);
    assert.match(elements.sensorsTable.innerHTML, /Oczekiwanie na dane kolektora/);
    assert.doesNotMatch(elements.sensorsTable.innerHTML, /Nie udało się|Brak uli/);
    sandbox.apiFixture = null;
    await vm.runInContext('fetchHiveData()', sandbox);
    vm.runInContext('renderSensorsTable()', sandbox);
    assert.match(elements.sensorsTable.innerHTML, /Nie udało się odczytać danych z kolektora/);
    sandbox.apiFixture = { hives: {} };
    await vm.runInContext('fetchHiveData()', sandbox);
    vm.runInContext('renderSensorsTable()', sandbox);
    assert.match(elements.sensorsTable.innerHTML, /Brak uli w kolektorze/);
}]);


tests.push(['dashboard distinguishes initial waiting from a failed first read', async () => {
    vm.runInContext('loadDemoData(); renderDashboard();', sandbox);
    assert.match(elements.hiveCards.innerHTML, /Oczekiwanie na dane kolektora/);
    assert.doesNotMatch(elements.hiveCards.innerHTML, /Sprawdź połączenie/);
    assert.equal(elements.summaryCoverage.textContent, 'Oczekiwanie na dane kolektora.');
    sandbox.apiFixture = null;
    await vm.runInContext('fetchHiveData()', sandbox);
    vm.runInContext('renderDashboard()', sandbox);
    assert.match(elements.hiveCards.innerHTML, /Sprawdź połączenie/);
    assert.equal(elements.summaryCoverage.textContent, 'Nie odebrano danych do podsumowania.');
    sandbox.apiFixture = { hives: {} };
    await vm.runInContext('fetchHiveData()', sandbox);
    vm.runInContext('renderDashboard()', sandbox);
    assert.match(elements.hiveCards.innerHTML, /Brak uli w kolektorze/);
}]);

tests.push(['header identifies empty, partial and populated collector snapshots', async () => {
    elements.connectionStatus = { style: {}, classList: { toggle() {} } };
    elements.statusText = {};
    try {
        for (const [fixture, expected] of [
            [{ hives: {} }, 'Kolektor odpowiada: brak uli na liście'],
            [{ hives: { FICT: { temp: 0 }, INVALID: null } }, 'Odebrano niepełne dane uli'],
            [{ hives: { FICT: { temp: 0 } } }, 'Odebrano dane uli'],
            [null, 'Dane uli niedostępne'],
        ]) {
            sandbox.apiFixture = fixture;
            await vm.runInContext('fetchHiveData()', sandbox);
            assert.equal(elements.statusText.textContent, expected);
        }
    } finally {
        delete elements.connectionStatus;
        delete elements.statusText;
    }
}]);

tests.push(['summary explains why records without aggregate measurements show blanks', async () => {
    const refresh = async hives => {
        sandbox.apiFixture = { hives };
        await vm.runInContext('fetchHiveData();', sandbox);
        vm.runInContext('updateSummaryMetrics();', sandbox);
    };
    await refresh({ NO_SAMPLE: { online: false }, INVALID: null });
    assert.match(elements.summaryCoverage.textContent, /tylko odebrane rekordy/);
    assert.match(elements.summaryCoverage.textContent, /Brak pomiarów temperatury, wilgotności i wagi/);
    assert.equal(elements.totalHives.textContent, 1);
    assert.equal(elements.alertsCount.textContent, '--');
    await refresh({ ZERO: { temp: 0, online: false } });
    assert.doesNotMatch(elements.summaryCoverage.textContent, /Brak pomiarów temperatury, wilgotności i wagi/);
    assert.equal(elements.avgTemp.textContent, '0.0');
    assert.equal(elements.alertsCount.textContent, 0);
}]);

tests.push(['summary discloses a measurement family absent from every received hive', async () => {
    const now = Math.floor(Date.now() / 1000);
    sandbox.apiFixture = { hives: {
        ZERO: { temp: 0, weight: 2, online: false, last_seen: now - 5 },
        OTHER: { temp: 0, weight: 3, online: false, last_seen: now - 5 },
    } };
    await vm.runInContext('fetchHiveData()', sandbox);
    vm.runInContext('updateSummaryMetrics()', sandbox);
    assert.match(elements.summaryCoverage.textContent, /wilgotność: 0\/2/);
    assert.doesNotMatch(elements.summaryCoverage.textContent, /temperatura.*0\/2/);
    assert.equal(elements.avgTemp.textContent, '0.0');
    assert.equal(elements.avgHumidity.textContent, '--');
}]);

tests.push(['sensor table discloses received hives with no usable readings', async () => {
    sandbox.apiFixture = { hives: {
        ZERO: { temp: 0 },
        MOTION: { motion: false, motion_detected: false },
        UNMEASURED: { online: false },
        INVALID: null,
    } };
    await vm.runInContext('fetchHiveData()', sandbox);
    vm.runInContext('renderSensorsTable()', sandbox);
    assert.match(elements.sensorsTable.innerHTML, /Bez odczytów sensorów: 1 z 3 odebranych uli/);
    assert.match(elements.sensorsTable.innerHTML, /Niepełne dane z kolektora/);
    assert.match(elements.sensorsTable.innerHTML, /TEMP-ZERO/);
    assert.match(elements.sensorsTable.innerHTML, /MOTION-MOTION/);

    sandbox.apiFixture = { hives: { ZERO: { temp: 0 } } };
    await vm.runInContext('fetchHiveData()', sandbox);
    vm.runInContext('renderSensorsTable()', sandbox);
    assert.doesNotMatch(elements.sensorsTable.innerHTML, /Bez odczytów sensorów/);
}]);

tests.push(['text details preserve confirmed CO2 without converting VOC or unavailable readings', () => {
    const modal = elements.hiveDetailsModal;
    try {
        elements.hiveDetailsModal = null;
        for (const [available, ppm, expected] of [
            [true, 650.25, true], [false, 650.25, false],
            ['true', 650.25, false], [true, '650.25', false], [true, 0, false],
        ]) {
            card({ co2_available: available, co2_eq: ppm, voc_idx: 0 });
            vm.runInContext("viewHiveDetails('TEST')", sandbox);
            assert.equal(sandbox.lastAlert.split('\n').includes('CO₂: 650.25 ppm'), expected);
            assert.ok(sandbox.lastAlert.split('\n').includes('Indeks VOC: 0'));
            assert.equal(sandbox.lastAlert.split('\n').includes('CO₂: brak odczytu'), available === true && !expected);
            if (available !== true) assert.doesNotMatch(sandbox.lastAlert, /ppm|CO₂/);
        }
    } finally {
        elements.hiveDetailsModal = modal;
    }
}]);

tests.push(['summary distinguishes fresh temperature alerts from older or undated results', async () => {
    const now = Math.floor(Date.now() / 1000);
    const refresh = async hives => {
        sandbox.apiFixture = { hives };
        await vm.runInContext('fetchHiveData()', sandbox);
        vm.runInContext('updateSummaryMetrics()', sandbox);
    };
    const older = { OLD_HIGH: { temp: 43, last_seen: now - 120 }, NO_TIME: { temp: 44 } };
    await refresh({ ...older, FRESH_ZERO: { temp: 0, last_seen: now - 5 } });
    assert.match(elements.summaryCoverage.textContent, /Wśród aktualnych temperatur próg przekracza: 0 z 1\./);
    assert.equal(elements.alertsCount.textContent, 2);
    await refresh(older);
    assert.match(elements.summaryCoverage.textContent, /Brak odczytów temperatury z aktualnym czasem\./);
    assert.equal(elements.alertsCount.textContent, 2);
    await refresh({ FRESH: { temp: 43, last_seen: now - 5 } });
    assert.doesNotMatch(elements.summaryCoverage.textContent, /aktualnych temperatur|Brak odczytów temperatury z aktualnym/);
    assert.equal(elements.alertsCount.textContent, 1);
}]);

tests.push(['hive card distinguishes an empty sensor record from a valid zero or unavailable CO2', async () => {
    const refresh = async hives => {
        sandbox.apiFixture = { hives };
        await vm.runInContext('fetchHiveData()', sandbox);
        vm.runInContext('renderDashboard()', sandbox);
        return elements.hiveCards.innerHTML;
    };
    for (const record of [{ online: false }, { co2: 650 }, { hum: 130 }]) {
        const html = await refresh({ NO_SAMPLE: record });
        assert.match(html, /Nie ma odczytów sensorów w tym rekordzie ula/);
    }
    for (const record of [{ temp: 0 }, { motion: false }, { voc: 0 }]) {
        const html = await refresh({ VALID: record });
        assert.doesNotMatch(html, /Nie ma odczytów sensorów w tym rekordzie ula/);
    }
}]);

tests.push(['text details explain records without readings while retaining verified zero and false', () => {
    const modal = elements.hiveDetailsModal;
    try {
        elements.hiveDetailsModal = null;
        for (const [data, unmeasured] of [
            [{ online: false }, true],
            [{ co2_available: false, co2_eq: 650 }, true],
            [{ temperature: 0 }, false],
            [{ motion_detected: false }, false],
            [{ voc_idx: 0 }, false],
        ]) {
            card(data);
            vm.runInContext("viewHiveDetails('TEST')", sandbox);
            assert.equal(sandbox.lastAlert.includes('Nie ma odczytów sensorów w tym rekordzie ula'), unmeasured);
        }
    } finally {
        elements.hiveDetailsModal = modal;
    }
}]);

tests.push(['sensor coverage counts all received hives without readings even when table has no measurements', async () => {
    const refresh = async hives => {
        sandbox.apiFixture = { hives };
        await vm.runInContext('fetchHiveData()', sandbox);
        vm.runInContext('renderSensorsTable()', sandbox);
        return elements.sensorsTable.innerHTML;
    };
    let html = await refresh({ FIRST: { online: false }, SECOND: { hum: 130 }, INVALID: null });
    assert.match(html, /Bez odczytów sensorów: 2 z 2 odebranych uli/);
    assert.match(html, /Niepełne dane z kolektora/);
    assert.match(html, /Brak odczytów sensorów w odebranej części danych/);
    html = await refresh({ FIRST: { online: false } });
    assert.match(html, /Bez odczytów sensorów: 1 z 1 odebranych uli/);
    html = await refresh({});
    assert.doesNotMatch(html, /Bez odczytów sensorów/);
    assert.match(html, /Brak uli w kolektorze/);
}]);

tests.push(['sensor table exposes its scope and distinguishes missing readings from zero', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const section = html.split('<div id="sensors"', 2)[1].split('<tbody id="sensorsTable"', 1)[0];
    const table = section.match(/<table[^>]*>/)?.[0] ?? '';
    assert.match(table, /aria-labelledby="sensorTableTitle"/);
    assert.match(table, /aria-describedby="sensorTableScope sensorTableStatus"/);
    assert.match(section, /<p[^>]*id="sensorTableStatus"[^>]*role="status"[^>]*>/);
    assert.ok(section.indexOf('id="sensorTableStatus"') < section.indexOf('<table'));
    assert.match(section, /<h2[^>]*id="sensorTableTitle"[^>]*>.*Stan sensorów<\/h2>/);
    assert.match(section, /id="sensorTableScope"[^>]*>[^<]*Brak wiersza nie oznacza zera/);
}]);

tests.push(['sensor table announces availability transitions without repeating unchanged polls', async () => {
    const published = [];
    let textContent = '';
    elements.sensorTableStatus = {
        get textContent() { return textContent; },
        set textContent(value) { textContent = value; published.push(value); },
    };
    const refresh = async fixture => {
        sandbox.apiFixture = fixture;
        await vm.runInContext('fetchHiveData();', sandbox);
        vm.runInContext('renderSensorsTable(); renderSensorsTable();', sandbox);
    };
    try {
        await refresh({ unexpected: true });
        await refresh({ hives: {} });
        const temperature = { temp: 0, last_seen: Date.now() / 1000 };
        const partial = { hives: { FICT: temperature, EMPTY: {}, INVALID: null } };
        await refresh(partial);
        await refresh(partial);
        await refresh({ hives: { FICT: temperature } });
        assert.deepEqual(published, [
            'Nie udało się odczytać danych z kolektora.',
            'Brak uli w kolektorze.',
            'Niepełne dane z kolektora. Bez odczytów sensorów: 1 z 2 odebranych uli.',
            'Odczytane dane sensorów.',
        ]);
        assert.match(elements.sensorsTable.innerHTML, /0[.]0 °C/);
    } finally {
        delete elements.sensorTableStatus;
    }
}]);

tests.push(['summary distinguishes a confirmed empty hive list from a read failure or zero', async () => {
    const refresh = async fixture => {
        sandbox.apiFixture = fixture;
        await vm.runInContext('fetchHiveData()', sandbox);
        vm.runInContext('updateSummaryMetrics()', sandbox);
    };
    await refresh({ hives: {} });
    assert.equal(elements.totalHives.textContent, 0);
    assert.equal(elements.summaryCoverage.textContent, 'Kolektor nie zwrócił żadnego ula.');
    await refresh({ unexpected: true });
    assert.equal(elements.totalHives.textContent, '--');
    assert.match(elements.summaryCoverage.textContent, /Nie odebrano danych/);
    await refresh({ hives: { ZERO: { temp: 0, last_seen: Math.floor(Date.now() / 1000), online: true } } });
    assert.equal(elements.totalHives.textContent, 1);
    assert.equal(elements.avgTemp.textContent, '0.0');
    assert.doesNotMatch(elements.summaryCoverage.textContent, /nie zwrócił żadnego ula|Nie odebrano/);
}]);

tests.push(['each view uses one clock snapshot at the freshness boundary', () => {
    const sampledAt = 1765000000000;
    const freshness = vm.runInContext('CONFIG.hiveFreshnessSeconds', sandbox);
    const boundary = sampledAt + freshness * 1000;
    let reads = 0;
    sandbox.Date = class extends Date {
        static now() { return boundary + 1000 * reads++; }
    };
    try {
        sandbox.hivesFixture = [{ id: 1, hive_id: 'TEST', is_online: true,
            timestamp: sampledAt / 1000, temperature: 0 }];
        vm.runInContext('AppState.hives = hivesFixture', sandbox);
        for (const [run, readView] of [
            ['renderDashboard()', () => elements.hiveCards.innerHTML],
            ['renderSensorsTable()', () => elements.sensorsTable.innerHTML],
            ["viewHiveDetails('TEST')", () => detailsContent.innerHTML],
        ]) {
            reads = 0;
            vm.runInContext(run, sandbox);
            const html = readView();
            assert.match(html, /status-online/);
            assert.doesNotMatch(html, /starszy odczyt/);
            if (run === 'renderDashboard()') assert.equal(elements.onlineHives.textContent, 1);
            vm.runInContext(run, sandbox);
            assert.match(readView(), /NIEAKTUALNY ODCZYT/);
            assert.match(readView(), /starszy odczyt/);
        }
    } finally {
        delete sandbox.Date;
    }
}]);

tests.push(['a re-render stops treating an expired cached sample as online', async () => {
    let now = 1765000000000;
    sandbox.Date = class extends Date { static now() { return now; } };
    try {
        sandbox.apiFixture = { hives: { FICT: { temp: 0, online: true, last_seen: now / 1000 } } };
        await vm.runInContext('fetchHiveData()', sandbox);
        const freshness = vm.runInContext('CONFIG.hiveFreshnessSeconds', sandbox);
        const views = () => {
            vm.runInContext('renderDashboard(); renderSensorsTable()', sandbox);
            return [elements.hiveCards.innerHTML, elements.sensorsTable.innerHTML];
        };
        now += 1000 * freshness;
        assert.ok(views().every(html => html.includes('status-online')));
        assert.equal(elements.onlineHives.textContent, 1);
        now += 1000;
        assert.ok(views().every(html => html.includes('NIEAKTUALNY ODCZYT')));
        assert.equal(elements.onlineHives.textContent, 0);
        assert.equal(elements.avgTemp.textContent, '0.0');
    } finally {
        delete sandbox.Date;
    }
}]);


tests.push(['a cached online sample is unconfirmed after the local clock moves behind it', async () => {
    const sampledAt = 1765000000000;
    let now = sampledAt;
    sandbox.Date = class extends Date { static now() { return now; } };
    try {
        sandbox.apiFixture = { hives: { FICT: { temp: 0, online: true, last_seen: sampledAt / 1000 } } };
        await vm.runInContext('fetchHiveData()', sandbox);
        const views = () => {
            vm.runInContext('renderDashboard(); renderSensorsTable()', sandbox);
            return [elements.hiveCards.innerHTML, elements.sensorsTable.innerHTML];
        };
        assert.ok(views().every(html => html.includes('status-online')));
        now -= 1000;
        assert.ok(views().every(html => html.includes('NIEPOTWIERDZONY')));
        assert.equal(elements.onlineHives.textContent, 0);
        assert.match(elements.summaryCoverage.textContent, /Ule bez potwierdzonego statusu: 1/);
        assert.equal(elements.avgTemp.textContent, '0.0');
        now = sampledAt;
        assert.ok(views().every(html => html.includes('status-online')));
        assert.equal(elements.onlineHives.textContent, 1);
    } finally {
        delete sandbox.Date;
    }
}]);


tests.push(['cached records initially ahead of the clock are re-evaluated without a new read', async () => {
    const sampledAt = 1765000000000;
    let now = sampledAt - 1000;
    const modal = elements.hiveDetailsModal;
    delete elements.hiveDetailsModal;
    sandbox.Date = class extends Date { static now() { return now; } };
    try {
        for (const payload of [
            { hives: { FICT: { temp: 0, online: true, last_seen: sampledAt / 1000 }, OFF: { online: false, last_seen: sampledAt / 1000 }, UNTIMED: { online: true, last_seen: null } } },
            [{ hive_id: 'FICT', temperature: 0, is_online: true, timestamp: sampledAt / 1000 }, { hive_id: 'OFF', is_online: false, timestamp: sampledAt / 1000 }, { hive_id: 'UNTIMED', is_online: true, timestamp: null }],
        ]) {
            now = sampledAt - 1000;
            sandbox.apiFixture = payload;
            await vm.runInContext('fetchHiveData()', sandbox);
            const observe = () => {
                vm.runInContext('renderDashboard(); renderSensorsTable(); viewHiveDetails("FICT")', sandbox);
                return { cards: elements.hiveCards.innerHTML, rows: elements.sensorsTable.innerHTML, details: sandbox.lastAlert };
            };
            let view = observe();
            assert.match(view.details, /NIEPOTWIERDZONY/);
            assert.equal(elements.onlineHives.textContent, 0);
            now = sampledAt;
            view = observe();
            assert.match(view.details, /ONLINE/);
            assert.match(view.cards, /status-online/);
            assert.match(view.rows, /status-online/);
            assert.match(view.cards, /OFFLINE/);
            assert.equal(elements.onlineHives.textContent, 1);
            assert.match(elements.summaryCoverage.textContent, /Ule bez potwierdzonego statusu: 1/);
            assert.equal(elements.avgTemp.textContent, '0.0');
            now += vm.runInContext('CONFIG.hiveFreshnessSeconds', sandbox) * 1000 + 1000;
            view = observe();
            assert.match(view.details, /NIEAKTUALNY ODCZYT/);
            assert.equal(elements.onlineHives.textContent, 0);
        }
    } finally {
        delete sandbox.Date;
        if (modal) elements.hiveDetailsModal = modal;
    }
}]);

tests.push(['a rejected hive read without error details clears the current summary and can recover', async () => {
    const goodFetch = sandbox.fetch;
    try {
        sandbox.apiFixture = { hives: { FICT: { temp: 0 } } };
        await vm.runInContext('fetchHiveData()', sandbox);
        vm.runInContext('updateSummaryMetrics()', sandbox);
        assert.equal(elements.avgTemp.textContent, '0.0');
        for (const rejection of [null, undefined]) {
            sandbox.fetch = async () => { throw rejection; };
            await vm.runInContext('fetchHiveData()', sandbox);
            vm.runInContext('updateSummaryMetrics(); renderSensorsTable()', sandbox);
            assert.equal(elements.totalHives.textContent, '--');
            assert.match(elements.summaryCoverage.textContent, /Nie odebrano danych/);
            sandbox.fetch = goodFetch;
            await vm.runInContext('fetchHiveData()', sandbox);
            vm.runInContext('updateSummaryMetrics()', sandbox);
            assert.equal(elements.avgTemp.textContent, '0.0');
        }
    } finally {
        sandbox.fetch = goodFetch;
    }
}]);

tests.push(['collector status leaves pending after a rejection without details and recovers', async () => {
    const originalFetch = sandbox.fetch;
    elements.collectorStatus = { style: {} };
    elements.connectionProgress = { style: {} };
    try {
        for (const rejection of [null, undefined]) {
            sandbox.fetch = async url => {
                if (url.includes('endpoint=health')) throw rejection;
                return { ok: true, json: async () => ({ hives: { FICT: { temp: 0 } } }) };
            };
            await vm.runInContext('refreshAllData()', sandbox);
            assert.match(elements.collectorStatus.textContent, /Brak połączenia z kolektorem/);
            assert.equal(elements.connectionProgress.style.width, '30%');
            assert.equal(elements.avgTemp.textContent, '0.0');
            assert.equal(vm.runInContext('AppState.isRefreshing', sandbox), false);
            sandbox.fetch = async url => ({
                ok: true,
                json: async () => url.includes('endpoint=health')
                    ? { collector: 'connected', mode: 'live' } : [],
            });
            await vm.runInContext('refreshAllData()', sandbox);
            assert.match(elements.collectorStatus.textContent, /Połączono z kolektorem/);
            assert.equal(elements.connectionProgress.style.width, '100%');
        }
    } finally {
        sandbox.fetch = originalFetch;
        delete elements.collectorStatus;
        delete elements.connectionProgress;
    }
}]);

tests.push(['open hive details mark their saved readings after failed and recovered polling', async () => {
    const originalFetch = sandbox.fetch;
    try {
        sandbox.fetch = async () => ({ ok: true, json: async () => ({ hives: { FICT: { temp: 0 } } }) });
        await vm.runInContext('fetchHiveData()', sandbox);
        vm.runInContext("viewHiveDetails('FICT')", sandbox);
        const shown = detailsContent.innerHTML;
        assert.match(shown, /id="hiveDetailsReadNotice" role="status"/);
        assert.match(shown, /0\.0/);
        const notice = elements.hiveDetailsReadNotice = { textContent: '' };
        sandbox.fetch = async () => { throw new Error('test response unavailable'); };
        await vm.runInContext('fetchHiveData()', sandbox);
        assert.match(notice.textContent, /Nie udało się odświeżyć/);
        assert.equal(detailsContent.innerHTML, shown);

        sandbox.fetch = async () => ({ ok: true, json: async () => ({ hives: { FICT: { temp: 7 } } }) });
        await vm.runInContext('fetchHiveData()', sandbox);
        assert.match(notice.textContent, /Nadeszła nowsza odpowiedź/);
        assert.equal(detailsContent.innerHTML, shown);
        vm.runInContext("viewHiveDetails('FICT')", sandbox);
        assert.match(detailsContent.innerHTML, /7\.0/);
        assert.doesNotMatch(detailsContent.innerHTML, /Nadeszła nowsza odpowiedź/);
    } finally {
        sandbox.fetch = originalFetch;
        delete elements.hiveDetailsReadNotice;
    }
}]);

tests.push(['open details distinguish partial absence from absence in a complete snapshot', async () => {
    const originalFetch = sandbox.fetch;
    try {
        const feed = async hives => {
            sandbox.fetch = async () => ({ ok: true, json: async () => ({ hives }) });
            await vm.runInContext('fetchHiveData()', sandbox);
        };
        await feed({ FICT: { temp: 0 } });
        vm.runInContext("viewHiveDetails('FICT')", sandbox);
        const shown = detailsContent.innerHTML;
        const notice = elements.hiveDetailsReadNotice = { textContent: '' };
        await feed({ INVALID: null });
        assert.match(notice.textContent, /Nie udało się odczytać żadnego rekordu ula/);
        assert.match(notice.textContent, /odczyty z chwili otwarcia/);
        assert.equal(detailsContent.innerHTML, shown);
        await feed({ OTHER: { temp: 3 }, INVALID: null });
        assert.match(notice.textContent, /Niepełna odpowiedź: brak rekordu tego ula/);
        await feed({});
        assert.match(notice.textContent, /Pełna odpowiedź nie zawiera tego ula/);
        assert.equal(detailsContent.innerHTML, shown);
        await feed({ FICT: { temp: 0 } });
        assert.match(notice.textContent, /Nadeszła nowsza odpowiedź/);
    } finally {
        sandbox.fetch = originalFetch;
        delete elements.hiveDetailsReadNotice;
    }
}]);

tests.push(['hive details move focus inside and return it without relying on a replaced card', async () => {
    const modal = elements.hiveDetailsModal;
    const doc = sandbox.document;
    const calls = [];
    let open = false;
    const control = name => ({ isConnected: true, focus() { calls.push(name); doc.activeElement = this; } });
    const opener = control('opener');
    const heading = control('heading');
    const first = control('first closing button');
    const last = control('last closing button');
    const fallback = control('dashboard');
    const listeners = {};
    elements.hiveDetailsTitle = heading;
    doc.activeElement = opener;
    doc.querySelectorAll = () => [elements.hiveDetailsModal];
    doc.querySelector = () => fallback;
    elements.hiveDetailsModal = {
        querySelector: modal.querySelector,
        contains: el => [heading, first, last].includes(el),
        querySelectorAll: selector => selector === 'button:not([disabled])' ? [first, last] : [],
        classList: {
            add() { open = true; },
            remove() { open = false; },
            contains() { return open; },
        },
        addEventListener(name, fn) { listeners[name] = fn; },
    };
    try {
        sandbox.apiFixture = { hives: { FICT: { temp: 0 } } };
        await vm.runInContext('fetchHiveData()', sandbox);
        vm.runInContext("initModals(); viewHiveDetails('FICT')", sandbox);
        assert.equal(open, true);
        assert.match(detailsContent.innerHTML, /<h2 id="hiveDetailsTitle" tabindex="-1">/);
        assert.match(detailsContent.innerHTML, /aria-label="Zamknij szczegóły ula"/);
        assert.deepEqual(calls, ['heading']);
        const tab = shiftKey => ({
            key: 'Tab', shiftKey, preventDefault() { this.defaultPrevented = true; },
        });
        const fromHeading = tab(true);
        listeners.keydown(fromHeading);
        assert.equal(fromHeading.defaultPrevented, true);
        assert.equal(doc.activeElement, last);
        const wrapForward = tab(false);
        listeners.keydown(wrapForward);
        assert.equal(wrapForward.defaultPrevented, true);
        assert.equal(doc.activeElement, first);
        const normalForward = tab(false);
        listeners.keydown(normalForward);
        assert.equal(normalForward.defaultPrevented, undefined);
        const wrapBackward = tab(true);
        listeners.keydown(wrapBackward);
        assert.equal(wrapBackward.defaultPrevented, true);
        assert.equal(doc.activeElement, last);
        calls.splice(1);
        const key = { key: 'Escape', preventDefault() { this.defaultPrevented = true; } };
        listeners.keydown(key);
        assert.equal(key.defaultPrevented, true);
        assert.equal(open, false);
        assert.deepEqual(calls, ['heading', 'opener']);

        vm.runInContext("viewHiveDetails('FICT')", sandbox);
        opener.isConnected = false; // Polling re-renders the cards.
        vm.runInContext("closeModal('hiveDetailsModal')", sandbox);
        assert.deepEqual(calls, ['heading', 'opener', 'heading', 'dashboard']);

        const disabledOpener = { isConnected: true, focus() { calls.push('no-op'); } };
        doc.activeElement = disabledOpener;
        vm.runInContext("viewHiveDetails('FICT'); closeModal('hiveDetailsModal')", sandbox);
        assert.equal(doc.activeElement, fallback);
        assert.deepEqual(calls.slice(-3), ['heading', 'no-op', 'dashboard']);

        vm.runInContext("viewHiveDetails('FICT')", sandbox);
        doc.activeElement = opener; // Focus already moved elsewhere before close.
        vm.runInContext("closeModal('hiveDetailsModal')", sandbox);
        assert.equal(doc.activeElement, opener);
        const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
        assert.match(html, /id="hiveDetailsModal" role="dialog" aria-labelledby="hiveDetailsTitle"/);
    } finally {
        elements.hiveDetailsModal = modal;
        delete elements.hiveDetailsTitle;
        delete doc.activeElement;
        delete doc.querySelectorAll;
        delete doc.querySelector;
    }
}]);

tests.push(['connection live region changes only when the collector state changes', () => {
    const savedText = elements.statusText;
    const savedIndicator = elements.connectionStatus;
    const updates = [];
    let label = 'Sprawdzanie połączenia…';
    elements.statusText = {
        get textContent() { return label; },
        set textContent(value) { updates.push(value); label = value; },
    };
    elements.connectionStatus = { classList: { toggle() {} }, style: {} };
    try {
        vm.runInContext(`
            AppState.hives = [{ hive_id: 'FICT' }];
            AppState.hiveSnapshotPartial = false;
            updateConnectionStatus(true);
            updateConnectionStatus(true);
            AppState.hiveSnapshotPartial = true;
            updateConnectionStatus(true);
            updateConnectionStatus(true);
            updateConnectionStatus(false);
            updateConnectionStatus(false);
            AppState.hives = [];
            AppState.hiveSnapshotPartial = false;
            updateConnectionStatus(true);
            updateConnectionStatus(true);
        `, sandbox);
        assert.deepEqual(updates, [
            'Odebrano dane uli', 'Odebrano niepełne dane uli',
            'Dane uli niedostępne', 'Kolektor odpowiada: brak uli na liście',
        ]);
    } finally {
        if (savedText === undefined) delete elements.statusText;
        else elements.statusText = savedText;
        if (savedIndicator === undefined) delete elements.connectionStatus;
        else elements.connectionStatus = savedIndicator;
    }
}]);

tests.push(['an unusable snapshot is distinguished from an empty apiary and a missing response', async () => {
    const saved = sandbox.apiFixture;
    const savedStatus = elements.statusText;
    const savedIndicator = elements.connectionStatus;
    const labels = [];
    let label = '';
    elements.statusText = {
        get textContent() { return label; },
        set textContent(value) { labels.push(value); label = value; },
    };
    elements.connectionStatus = { classList: { toggle() {} }, style: {} };
    try {
        for (const [hives, expectedCount] of [[{ INVALID: null }, '--'], [{ INVALID: null }, '--'], [{}, 0], [{ INVALID: null }, '--'], [null, '--']]) {
            sandbox.apiFixture = hives === null ? null : { hives };
            await vm.runInContext('fetchHiveData()', sandbox);
            vm.runInContext('renderDashboard(); renderSensorsTable()', sandbox);
            assert.equal(elements.totalHives.textContent, expectedCount);
            assert.equal(elements.onlineHives.textContent, expectedCount);
            const panels = [
                elements.hiveCards.innerHTML, elements.summaryCoverage.textContent,
                elements.sensorsTable.innerHTML,
            ];
            for (const html of panels) {
                if (hives === null) {
                    assert.doesNotMatch(html, /Nie udało się odczytać żadnego rekordu ula|Brak uli w kolektorze/);
                } else if (expectedCount === '--') {
                    assert.match(html, /Nie udało się odczytać żadnego rekordu ula/);
                    assert.doesNotMatch(html, /Brak uli w kolektorze|nie zwrócił żadnego ula/);
                } else {
                    assert.match(html, /Brak uli w kolektorze|nie zwrócił żadnego ula/);
                }
            }
        }
        assert.deepEqual(labels, [
            'Nie udało się odczytać żadnego rekordu ula',
            'Kolektor odpowiada: brak uli na liście',
            'Nie udało się odczytać żadnego rekordu ula',
            'Dane uli niedostępne',
        ]);
    } finally {
        sandbox.apiFixture = saved;
        if (savedStatus === undefined) delete elements.statusText;
        else elements.statusText = savedStatus;
        if (savedIndicator === undefined) delete elements.connectionStatus;
        else elements.connectionStatus = savedIndicator;
    }
}]);


tests.push(['sensor table status distinguishes old and unconfirmed observation times', () => {
    const saved = elements.sensorTableStatus;
    const changes = [];
    let value = '';
    elements.sensorTableStatus = {
        get textContent() { return value; },
        set textContent(next) { changes.push(next); value = next; },
    };
    try {
        vm.runInContext(`
            const clockForTableStatus = Date.now() / 1000;
            AppState.hiveSnapshotPartial = false;
            AppState.hives = [
                {hive_id: 'OLD', temperature: 0, humidity: 50, timestamp: clockForTableStatus - 300},
                {hive_id: 'FUTURE', temperature: 23, timestamp: clockForTableStatus + 300},
                {hive_id: 'MISSING', temperature: 22},
                {hive_id: 'FRESH', temperature: 20, timestamp: clockForTableStatus - 1},
                {hive_id: 'EMPTY', timestamp: clockForTableStatus - 300},
            ];
            renderSensorsTable();
            renderSensorsTable();
        `, sandbox);
        assert.equal(changes.length, 1);
        assert.match(value, /Starsze odczyty \(liczba uli\): 1[.]/);
        assert.match(value, /Odczyty bez wiarygodnego czasu \(liczba uli\): 2[.]/);
        assert.match(value, /Bez odczytów sensorów: 1 z 5/);
        assert.match(elements.sensorsTable.innerHTML, /0[.]0 °C/);
        vm.runInContext(`
            const freshTableSample = Date.now() / 1000 - 1;
            AppState.hives = [{hive_id: 'FRESH', temperature: 0, timestamp: freshTableSample}];
            renderSensorsTable();
        `, sandbox);
        assert.equal(changes.length, 2);
        assert.equal(value, 'Odczytane dane sensorów.');
    } finally {
        if (saved === undefined) delete elements.sensorTableStatus;
        else elements.sensorTableStatus = saved;
    }
}]);


tests.push(['old positive observation is not a reported disconnection', () => {
    const now = 1800000000;
    sandbox.statusFixtures = [
        {reportedOnline: true, timestamp: now - 61},
        {reportedOnline: true, timestamp: now - 60},
        {reportedOnline: false, timestamp: now - 61},
        {reportedOnline: null, timestamp: now - 61},
    ];
    try {
        const labels = vm.runInContext(
            'statusFixtures.map(hive => hiveConnectionStatus(hive, 1800000000).label)', sandbox);
        assert.deepEqual(Array.from(labels), [
            'NIEAKTUALNY ODCZYT', 'ONLINE', 'OFFLINE', 'NIEPOTWIERDZONY',
        ]);
    } finally {
        delete sandbox.statusFixtures;
    }
}]);


tests.push(['navigation exposes exactly the current dashboard panel', () => {
    const markup = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const buttons = Array.from(markup.matchAll(/<button class="nav-tab[^"]*"[^>]*>/g), m => m[0]);
    assert.equal(buttons.length, 6);
    for (const button of buttons) {
        const panel = button.match(/data-tab="([^"]+)"/)[1];
        assert.ok(button.includes('aria-controls="' + panel + '"'));
    }
    const makeTab = (name, current) => {
        const attrs = new Map([['data-tab', name], ['aria-controls', name]]);
        if (current) attrs.set('aria-current', 'true');
        return {
            classList: { add() {}, remove() {} },
            addEventListener(_name, listener) { this.listener = listener; },
            setAttribute(name, value) { attrs.set(name, value); },
            removeAttribute(name) { attrs.delete(name); },
            getAttribute(name) { return attrs.get(name) ?? null; },
        };
    };
    const tabs = [makeTab('dashboard', true), makeTab('sensors', false),
        makeTab('missing-panel', false), makeTab('other-element', false)];
    const makePanel = (active) => {
        const values = new Set(active ? ['active'] : []);
        return {classList: {add: value => values.add(value), remove: value => values.delete(value)}, values};
    };
    const saved = [elements.dashboard, elements.sensors, elements['other-element']];
    const panels = [elements.dashboard = makePanel(true), elements.sensors = makePanel(false)];
    elements['other-element'] = makePanel(false);
    const original = sandbox.document.querySelectorAll;
    sandbox.document.querySelectorAll = selector => selector === '.nav-tab' ? tabs : panels;
    try {
        vm.runInContext('initTabs()', sandbox);
        for (const tab of tabs.slice(2)) {
            tab.listener();
            assert.equal(tab.getAttribute('aria-current'), null);
            assert.equal(tabs[0].getAttribute('aria-current'), 'true');
            assert.equal(panels[0].values.has('active'), true);
        }
        tabs[1].setAttribute('aria-controls', 'dashboard');
        tabs[1].listener();
        assert.equal(tabs[0].getAttribute('aria-current'), 'true');
        tabs[1].setAttribute('aria-controls', 'sensors');
        tabs[1].listener();
        assert.equal(panels[0].values.has('active'), false);
        assert.equal(panels[1].values.has('active'), true);
        assert.equal(tabs[0].getAttribute('aria-current'), null);
        assert.equal(tabs[1].getAttribute('aria-current'), 'true');
        tabs[0].listener();
        assert.equal(tabs[0].getAttribute('aria-current'), 'true');
        assert.equal(tabs[1].getAttribute('aria-current'), null);
        assert.equal(panels[0].values.has('active'), true);
        assert.equal(panels[1].values.has('active'), false);
    } finally {
        ['dashboard', 'sensors', 'other-element'].forEach((id, i) => {
            if (saved[i] === undefined) delete elements[id];
            else elements[id] = saved[i];
        });
        if (original === undefined) delete sandbox.document.querySelectorAll;
        else sandbox.document.querySelectorAll = original;
    }
}]);


tests.push(['sensor status announces coverage even when every hive lacks readings', () => {
    const saved = elements.sensorTableStatus;
    elements.sensorTableStatus = {textContent: ''};
    try {
        vm.runInContext(`
            AppState.hiveSnapshotAvailable = true;
            AppState.hiveSnapshotPartial = false;
            AppState.hives = [{hive_id: 'A'}, {hive_id: 'B'}];
            renderSensorsTable();
        `, sandbox);
        assert.equal(elements.sensorTableStatus.textContent,
            'Brak rzeczywistych odczytów sensorów. Bez odczytów sensorów: 2 z 2 odebranych uli.');
        vm.runInContext(`
            AppState.hiveSnapshotPartial = true;
            AppState.hives = [{hive_id: 'A'}];
            renderSensorsTable();
        `, sandbox);
        assert.equal(elements.sensorTableStatus.textContent,
            'Brak odczytów sensorów w odebranej części danych. Bez odczytów sensorów: 1 z 1 odebranych uli.');
        vm.runInContext(`
            AppState.hiveSnapshotPartial = false;
            AppState.hives = [];
            renderSensorsTable();
        `, sandbox);
        assert.equal(elements.sensorTableStatus.textContent, 'Brak uli w kolektorze.');
    } finally {
        if (saved === undefined) delete elements.sensorTableStatus;
        else elements.sensorTableStatus = saved;
    }
}]);

tests.push(['sensor table retains rows across identical polls but replaces changed data', () => {
    const saved = elements.sensorsTable;
    try {
        let markup = '';
        let writes = 0;
        elements.sensorsTable = {
            get innerHTML() { return markup; },
            set innerHTML(next) { markup = next; writes++; },
        };
        vm.runInContext(`
            AppState.hiveSnapshotAvailable = true;
            AppState.hiveSnapshotPartial = false;
            AppState.hives = [{hive_id: 'POLL', temperature: 0}];
            renderSensorsTable();
            AppState.hives = [{hive_id: 'POLL', temperature: 0}];
            renderSensorsTable();
        `, sandbox);
        assert.equal(writes, 1);
        assert.match(markup, /0[.]0 °C/);
        vm.runInContext(`
            AppState.hives[0].temperature = 1;
            renderSensorsTable();
        `, sandbox);
        assert.equal(writes, 2);
        assert.match(markup, /1[.]0 °C/);
        vm.runInContext('AppState.hives = []; renderSensorsTable(); renderSensorsTable()', sandbox);
        assert.equal(writes, 3);
        assert.match(markup, /Brak uli w kolektorze/);
        elements.sensorsTable = {innerHTML: ''};
        vm.runInContext('renderSensorsTable()', sandbox);
        assert.match(elements.sensorsTable.innerHTML, /Brak uli w kolektorze/);
    } finally {
        elements.sensorsTable = saved;
    }
}]);

tests.push(['sensor table busy follows its snapshot rather than the collector health request', async () => {
    const savedFetch = sandbox.fetch;
    const savedCollector = elements.collectorStatus;
    const savedProgress = elements.connectionProgress;
    elements.collectorStatus = {style: {}};
    elements.connectionProgress = {style: {}};
    let resolveSnapshot, resolveHealth;
    const snapshot = new Promise(resolve => { resolveSnapshot = resolve; });
    const health = new Promise(resolve => { resolveHealth = resolve; });
    const sensorRows = elements.sensorsTable;
    try {
        sandbox.fetch = url => url.includes('endpoint=health') ? health : snapshot;
        const refreshing = vm.runInContext('refreshAllData()', sandbox);
        assert.equal(sensorRows['aria-busy'], 'true');
        await vm.runInContext('refreshAllData()', sandbox);
        assert.equal(sensorRows['aria-busy'], 'true');
        resolveSnapshot({ok: true, json: async () => ({hives: {H1: {temp: 0}}})});
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(sensorRows['aria-busy'], 'false');
        assert.match(sensorRows.innerHTML, /0[.]0 °C/);
        assert.equal(vm.runInContext('AppState.isRefreshing', sandbox), true);
        resolveHealth({ok: true, json: async () => ({collector: 'connected', mode: 'live'})});
        await refreshing;

        sandbox.fetch = async url => {
            if (url.includes('endpoint=health')) return {ok: true, json: async () => ({})};
            throw new Error('synthetic unavailable snapshot');
        };
        const failed = vm.runInContext('refreshAllData()', sandbox);
        assert.equal(sensorRows['aria-busy'], 'true');
        await failed;
        assert.equal(sensorRows['aria-busy'], 'false');
        assert.match(sensorRows.innerHTML, /Nie udało się odczytać danych/);
    } finally {
        resolveSnapshot({ok: true, json: async () => ({hives: {}})});
        resolveHealth({ok: true, json: async () => ({})});
        sandbox.fetch = savedFetch;
        if (savedCollector === undefined) delete elements.collectorStatus;
        else elements.collectorStatus = savedCollector;
        if (savedProgress === undefined) delete elements.connectionProgress;
        else elements.connectionProgress = savedProgress;
    }
}]);

tests.push(['a single refresh gives cards and sensor rows the same freshness instant', async () => {
    const savedFetch = sandbox.fetch;
    const savedCollector = elements.collectorStatus;
    const savedProgress = elements.connectionProgress;
    const savedRender = vm.runInContext('renderDashboard', sandbox);
    const sampledAt = 1765000000000;
    const freshSeconds = vm.runInContext('CONFIG.hiveFreshnessSeconds', sandbox);
    let now = sampledAt + freshSeconds * 1000;
    sandbox.Date = class extends Date { static now() { return now; } };
    sandbox.advanceClock = () => { now += 1000; };
    elements.collectorStatus = {style: {}};
    elements.connectionProgress = {style: {}};
    try {
        sandbox.fetch = async url => ({ok: true, json: async () => url.includes('endpoint=health')
            ? {collector: 'connected', mode: 'live'}
            : {hives: {H1: {temp: 0, online: true, last_seen: sampledAt / 1000}}}});
        sandbox.originalRender = savedRender;
        vm.runInContext('renderDashboard = (...args) => { originalRender(...args); advanceClock(); }', sandbox);

        await vm.runInContext('refreshAllData()', sandbox);
        assert.equal(elements.onlineHives.textContent, 1);
        assert.match(elements.hiveCards.innerHTML, /status-online/);
        assert.match(elements.sensorsTable.innerHTML, /status-online/);
        assert.match(elements.sensorsTable.innerHTML, /0[.]0 °C/);

        await vm.runInContext('refreshAllData()', sandbox);
        assert.equal(elements.onlineHives.textContent, 0);
        assert.match(elements.hiveCards.innerHTML, /NIEAKTUALNY ODCZYT/);
        assert.match(elements.sensorsTable.innerHTML, /NIEAKTUALNY ODCZYT/);
    } finally {
        vm.runInContext('renderDashboard = originalRender', sandbox);
        delete sandbox.originalRender;
        delete sandbox.advanceClock;
        delete sandbox.Date;
        sandbox.fetch = savedFetch;
        if (savedCollector === undefined) delete elements.collectorStatus;
        else elements.collectorStatus = savedCollector;
        if (savedProgress === undefined) delete elements.connectionProgress;
        else elements.connectionProgress = savedProgress;
    }
}]);

tests.push(['open details distinguish a new partial reply that still includes the viewed hive', async () => {
    const savedFetch = sandbox.fetch;
    try {
        const feed = async hives => {
            sandbox.fetch = async () => ({ ok: true, json: async () => ({ hives }) });
            await vm.runInContext('fetchHiveData()', sandbox);
        };
        await feed({ FICT: { temp: 0 } });
        vm.runInContext("viewHiveDetails('FICT')", sandbox);
        const shown = detailsContent.innerHTML;
        let message = '';
        let writes = 0;
        const notice = elements.hiveDetailsReadNotice = {
            get textContent() { return message; },
            set textContent(value) { message = value; writes++; },
        };
        await feed({ FICT: { temp: 7 }, BAD: null });
        assert.match(notice.textContent, /Niepełna odpowiedź zawiera rekord tego ula/);
        assert.match(notice.textContent, /chwili otwarcia/);
        assert.equal(detailsContent.innerHTML, shown);
        await feed({ FICT: { temp: 8 }, BAD: null });
        assert.equal(writes, 1);
        await feed({ FICT: { temp: 9 } });
        assert.match(notice.textContent, /Nadeszła nowsza odpowiedź/);
        assert.doesNotMatch(notice.textContent, /Niepełna odpowiedź/);
        assert.equal(writes, 2);
        assert.equal(detailsContent.innerHTML, shown);
    } finally {
        sandbox.fetch = savedFetch;
        delete elements.hiveDetailsReadNotice;
    }
}]);

tests.push(['summary reuses the age classification for coverage and temperature alerts', () => {
    const now = 1765000000;
    const readings = [0, 0, 0, 0];
    const make = (index, time, values) => ({
        hive_id: 'CASE' + index, reportedOnline: false, ...values,
        get timestamp() { readings[index]++; return time; },
    });
    sandbox.hivesFixture = [
        make(0, now - 80, { temperature: 100 }),
        make(1, now + 10, { temperature: 0 }),
        make(2, now - 1, { humidity: 0, weight: 0 }),
        make(3, now - 80, {}),
    ];
    try {
        vm.runInContext('AppState.hives = hivesFixture; AppState.hiveSnapshotAvailable = true; updateSummaryMetrics(' + now + ')', sandbox);
        assert.equal(elements.avgTemp.textContent, '50.0');
        assert.equal(elements.avgHumidity.textContent, '0.0');
        assert.equal(elements.totalWeight.textContent, '0.00');
        assert.equal(elements.alertsCount.textContent, 1);
        assert.match(elements.summaryCoverage.textContent, /Starsze odczyty w podsumowaniu \(liczba uli\): 1/);
        assert.match(elements.summaryCoverage.textContent, /Wśród starszych temperatur próg przekracza: 1 z 1/);
        assert.match(elements.summaryCoverage.textContent, /Z tych temperatur próg przekracza: 0 z 1/);
        assert.deepEqual(readings, [4, 4, 4, 3]);
    } finally {
        delete sandbox.hivesFixture;
    }
}]);


tests.push(['automatic refresh logs an asynchronous failure and permits the next tick', async () => {
    const errors = [], timers = [];
    const scope = vm.createContext({
        performance: { now: () => 1000 },
        document: { addEventListener() {}, getElementById() { return null; } },
        console: { error(...args) { errors.push(args); } },
        setInterval(fn, delay) { timers.push({ fn, delay }); return timers.length; },
        clearInterval() {},
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8'), scope);
    vm.runInContext(`
        let attempts = 0;
        refreshAllData = () => {
            const attempt = ++attempts;
            if (attempt === 1) return { then(_, reject) { reject(new Error('synthetic read failure')); } };
            if (attempt === 2) return { then(_, reject) { reject(null); } };
            return Promise.resolve();
        };
        startAutoRefresh();
    `, scope);
    const tick = timers.find(entry => entry.delay === 10000).fn;
    await tick();
    await tick();
    await tick();
    assert.equal(vm.runInContext('attempts', scope), 3);
    assert.deepEqual(errors.map(row => row.slice(1)), [
        ['Błąd podczas automatycznego odświeżania', 'synthetic read failure'],
        ['Błąd podczas automatycznego odświeżania', 'Brak szczegółów błędu'],
    ]);
    vm.runInContext('stopAutoRefresh()', scope);
}]);


tests.push(['header does not rewrite an unchanged snapshot date on repeated failures', () => {
    let hidden = true, label = '', shown = '', attr = null;
    const writes = { label: 0, text: 0, hidden: 0, stamp: 0 };
    elements.hiveSnapshotReadTime = {
        get textContent() { return label; },
        set textContent(value) { label = value; writes.label++; },
    };
    elements.hiveSnapshotReadDate = {
        get hidden() { return hidden; },
        set hidden(value) { hidden = value; writes.hidden++; },
        get textContent() { return shown; },
        set textContent(value) { shown = value; writes.text++; },
        getAttribute() { return attr; },
        setAttribute(name, value) { assert.equal(name, 'datetime'); attr = value; writes.stamp++; },
        removeAttribute(name) { assert.equal(name, 'datetime'); attr = null; writes.stamp++; },
    };
    const prior = vm.runInContext('AppState.lastHiveSnapshotReadAt', sandbox);
    sandbox.priorHiveRead = prior;
    try {
        vm.runInContext('AppState.lastHiveSnapshotReadAt = new Date("2026-12-09T12:00:00Z"); updateConnectionStatus(true)', sandbox);
        assert.equal(attr, "2026-12-09T12:00:00.000Z");
        assert.equal(hidden, false);
        const first = { ...writes };
        vm.runInContext('updateConnectionStatus(false); updateConnectionStatus(false)', sandbox);
        assert.deepEqual(writes, first);
        vm.runInContext('AppState.lastHiveSnapshotReadAt = new Date("2026-12-09T12:01:00Z"); updateConnectionStatus(true)', sandbox);
        assert.equal(attr, "2026-12-09T12:01:00.000Z");
        assert.equal(writes.stamp, first.stamp + 1);
        assert.equal(writes.text, first.text + 1);
        assert.equal(writes.label, first.label);
    } finally {
        vm.runInContext('AppState.lastHiveSnapshotReadAt = priorHiveRead', sandbox);
        delete sandbox.priorHiveRead;
        delete elements.hiveSnapshotReadTime;
        delete elements.hiveSnapshotReadDate;
    }
}]);


tests.push(['refresh handles missing rejection details and releases its busy state', async () => {
    const logs = [];
    const marks = [];
    const scope = vm.createContext({
        performance: { now: () => 1000 },
        document: {
            addEventListener() {},
            getElementById(id) {
                if (id === 'sensorsTable') return { setAttribute(...args) { marks.push(args); } };
                return null;
            },
        },
        console,
        capture(...row) { logs.push(row); },
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8'), scope);
    await vm.runInContext(`
        let attempts = 0;
        logMessage = (...args) => capture(...args);
        fetchHiveData = async () => { if (++attempts === 1) throw null; };
        checkCollectorConnection = async () => { if (attempts === 0) throw undefined; };
        renderDashboard = renderSensorsTable = renderEffectorsTable = () => {};
        (async () => {
            await refreshAllData();
            await refreshAllData();
        })()
    `, scope);
    assert.deepEqual(logs, [
        ['warn', 'Błąd odświeżania stanu kolektora', 'Brak szczegółów błędu'],
        ['error', 'Błąd odświeżania danych', 'Brak szczegółów błędu'],
    ]);
    assert.deepEqual(marks.map(row => row[1]), ['true', 'false', 'true', 'false']);
    assert.equal(vm.runInContext('attempts', scope), 2);
    assert.equal(vm.runInContext('AppState.isRefreshing', scope), false);
}]);


tests.push(['collector status announces transitions but not identical health polls', async () => {
    const saved = sandbox.fetch;
    const writes = [];
    let label = '', data = {collector: 'connected', mode: 'live'};
    const markup = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    assert.match(markup, /id="collectorStatus" role="status"/);
    elements.collectorStatus = {
        style: {},
        get textContent() { return label; },
        set textContent(value) { label = value; writes.push(value); },
    };
    elements.connectionProgress = {style: {}};
    sandbox.fetch = async () => ({ok: true, json: async () => data});
    try {
        const poll = () => vm.runInContext('checkCollectorConnection()', sandbox);
        assert.equal(await poll(), true);
        assert.equal(await poll(), true);
        assert.equal(writes.length, 1);
        assert.match(writes[0], /Połączono/);
        data = {collector: 'disconnected'};
        assert.equal(await poll(), false);
        assert.equal(await poll(), false);
        assert.equal(writes.length, 2);
        assert.match(writes[1], /kolektor jest odłączony/);
        data = {collector: 'connected', mode: 'live'};
        assert.equal(await poll(), true);
        assert.equal(writes.length, 3);
        assert.match(writes[2], /Połączono/);
    } finally {
        sandbox.fetch = saved;
        delete elements.collectorStatus;
        delete elements.connectionProgress;
    }
}]);

tests.push(['manual and automatic collector checks share the in-flight response', async () => {
    const saved = sandbox.fetch;
    const releases = [];
    let requests = 0;
    elements.collectorStatus = {textContent: '', style: {}};
    elements.connectionProgress = {style: {}};
    sandbox.fetch = () => {
        requests++;
        return new Promise(resolve => releases.push(resolve));
    };
    const check = () => vm.runInContext('checkCollectorConnection()', sandbox);
    try {
        const first = check();
        const second = check();
        const shared = first === second;
        const started = requests;
        releases.splice(0).forEach(resolve => resolve({
            ok: true, json: async () => ({collector: 'disconnected'}),
        }));
        assert.deepEqual(await Promise.all([first, second]), [false, false]);
        assert.equal(started, 1);
        assert.equal(shared, true);
        assert.match(elements.collectorStatus.textContent, /kolektor jest odłączony/);
        const retry = check();
        assert.equal(requests, 2);
        releases.shift()({ok: true, json: async () => ({collector: 'connected', mode: 'live'})});
        assert.equal(await retry, true);
        assert.match(elements.collectorStatus.textContent, /Połączono/);
    } finally {
        sandbox.fetch = saved;
        delete elements.collectorStatus;
        delete elements.connectionProgress;
    }
}]);

tests.push(['dashboard keeps unchanged cards and still updates real snapshot changes', () => {
    const saved = elements.hiveCards;
    let markup = '';
    let writes = 0;
    elements.hiveCards = {
        get innerHTML() { return markup; },
        set innerHTML(next) { markup = next; writes++; },
    };
    try {
        vm.runInContext(`
            AppState.hiveSnapshotAvailable = true;
            AppState.hiveSnapshotPartial = false;
            AppState.hiveSnapshotNoUsableRecords = false;
            AppState.hives = [{hive_id: 'POLL', temperature: 0}];
            renderDashboard(1000);
            AppState.hives = [{hive_id: 'POLL', temperature: 0}];
            renderDashboard(1000);
        `, sandbox);
        assert.equal(writes, 1);
        assert.match(markup, /Szczegóły/);
        vm.runInContext(`
            AppState.hiveSnapshotPartial = true;
            renderDashboard(1000);
        `, sandbox);
        assert.equal(writes, 2);
        assert.match(markup, /Niepełne dane/);
        vm.runInContext(`
            AppState.hives = [];
            AppState.hiveSnapshotPartial = false;
            renderDashboard(1000);
            renderDashboard(1000);
        `, sandbox);
        assert.equal(writes, 3);
        assert.match(markup, /Brak uli w kolektorze/);
    } finally {
        elements.hiveCards = saved;
    }
}]);

tests.push(['identical summary metrics do not replace DOM text or restyle alerts', () => {
    const keys = ['totalHives', 'onlineHives', 'avgTemp', 'avgHumidity', 'totalWeight', 'alertsCount'];
    const saved = Object.fromEntries(keys.map(id => [id, elements[id]]));
    const writes = [];
    let color = '';
    for (const id of keys) {
        let value = '';
        elements[id] = {
            style: {
                get color() { return color; },
                set color(next) {
                    writes.push('color');
                    color = next === '#dc3545' ? 'rgb(220, 53, 69)' : next;
                },
            },
            get textContent() { return value; },
            set textContent(next) { writes.push(id); value = String(next); },
        };
    }
    const render = (hives) => {
        sandbox.hivesFixture = hives;
        vm.runInContext('AppState.hives = hivesFixture; AppState.hiveSnapshotAvailable = true; updateSummaryMetrics(200)', sandbox);
    };
    const previous = vm.runInContext('AppState.hiveSnapshotAvailable', sandbox);
    try {
        const sample = {timestamp: 180, temperature: 99, humidity: 0, weight: 0, online: true};
        render([sample]);
        assert.equal(elements.avgHumidity.textContent, '0.0');
        assert.equal(elements.alertsCount.textContent, '1');
        assert.equal(color, 'rgb(220, 53, 69)');
        writes.length = 0;
        render([{...sample}]);
        assert.deepEqual(writes, []);
        render([{...sample, temperature: 0}]);
        assert.deepEqual(writes, ['avgTemp', 'alertsCount', 'color']);
        assert.equal(elements.alertsCount.textContent, '0');
        render([]);
        assert.equal(elements.totalHives.textContent, '0');
        assert.equal(elements.alertsCount.textContent, '--');
    } finally {
        Object.assign(elements, saved);
        sandbox.summaryPrior = previous;
        vm.runInContext('AppState.hiveSnapshotAvailable = summaryPrior', sandbox);
        delete sandbox.summaryPrior;
    }
}]);

tests.push(['hive details buttons have distinct names even without sensor readings', () => {
    const prior = vm.runInContext('AppState.hives', sandbox);
    sandbox.detailsButtonFixture = [{hive_id: 'PÓŁNOC & WSCHÓD', temperature: 0}, {hive_id: 'POŁUDNIE'}];
    try {
        vm.runInContext('AppState.hives = detailsButtonFixture; renderDashboard(1000)', sandbox);
        const markup = elements.hiveCards.innerHTML;
        assert.match(markup, /<button[^>]+aria-label="Szczegóły ula PÓŁNOC &amp; WSCHÓD"[^>]*>\s*📊 Szczegóły/);
        assert.match(markup, /<button[^>]+aria-label="Szczegóły ula POŁUDNIE"[^>]*>\s*📊 Szczegóły/);
        assert.match(markup, /Nie ma odczytów sensorów w tym rekordzie ula/);
    } finally {
        sandbox.hivesBeforeDetailsButtons = prior;
        vm.runInContext('AppState.hives = hivesBeforeDetailsButtons', sandbox);
        delete sandbox.hivesBeforeDetailsButtons;
        delete sandbox.detailsButtonFixture;
    }
}]);

tests.push(['details distinguish a reported CO2 sensor with missing data from unconfirmed availability', () => {
    for (const [available, ppm, missing, reading] of [
        [true, null, true, false], [true, 0, true, false],
        [false, 650, false, false], [undefined, 650, false, false],
        [true, 650, false, true],
    ]) {
        card({ co2_available: available, co2_eq: ppm });
        vm.runInContext("viewHiveDetails('TEST')", sandbox);
        assert.equal(detailsContent.innerHTML.includes('<p>CO₂: brak odczytu</p>'), missing);
        assert.equal(detailsContent.innerHTML.includes('CO₂: 650 ppm'), reading);
    }
}]);

tests.push(['overview counts only confirmed CO2 sensors with missing readings and clears recovered coverage', () => {
    const now = 1765000000;
    sandbox.co2CoverageFixture = [
        { hive_id: 'A', co2_available: true, co2_eq: null, temperature: 0, timestamp: now },
        { hive_id: 'B', co2_available: true, co2_eq: 0, timestamp: now },
        { hive_id: 'C', co2_available: true, co2_eq: 634.5, timestamp: now },
        { hive_id: 'D', co2_eq: 501, timestamp: now },
        { hive_id: 'E', co2_available: false, co2_eq: 555, timestamp: now },
    ];
    try {
        const refresh = () => vm.runInContext(
            'AppState.hives = co2CoverageFixture; updateSummaryMetrics(' + now + ')', sandbox);
        refresh();
        assert.equal(elements.avgTemp.textContent, '0.0');
        assert.match(elements.summaryCoverage.textContent, /Potwierdzony czujnik CO₂ bez odczytu \(liczba uli\): 2\./);
        sandbox.co2CoverageFixture[0].co2_eq = 620;
        sandbox.co2CoverageFixture[1].co2_eq = 621;
        refresh();
        assert.doesNotMatch(elements.summaryCoverage.textContent, /Potwierdzony czujnik CO₂ bez odczytu/);
    } finally {
        delete sandbox.co2CoverageFixture;
    }
}]);

tests.push(['overview counts empty records separately from auxiliary-only or zero readings', () => {
    const now = 1765000000;
    const prior = vm.runInContext('AppState.hives', sandbox);
    sandbox.emptyCoverageFixture = [
        { hive_id: 'P', temperature: 0, timestamp: now },
        { hive_id: 'B', battery_level: 0, timestamp: now },
        { hive_id: 'R', motion_detected: false, timestamp: now },
        { hive_id: 'C', co2_available: true, co2_eq: null, timestamp: now },
        { hive_id: 'E', timestamp: now },
    ];
    try {
        const refresh = () => vm.runInContext(
            'AppState.hives = emptyCoverageFixture; updateSummaryMetrics(' + now + ')', sandbox);
        refresh();
        assert.equal(elements.avgTemp.textContent, '0.0');
        assert.match(elements.summaryCoverage.textContent, /Bez odczytów sensorów: 2 z 5 odebranych uli/);
        assert.match(elements.summaryCoverage.textContent, /Potwierdzony czujnik CO₂ bez odczytu \(liczba uli\): 1/);
        sandbox.emptyCoverageFixture[3].co2_eq = 620;
        refresh();
        assert.match(elements.summaryCoverage.textContent, /Bez odczytów sensorów: 1 z 5 odebranych uli/);
        sandbox.emptyCoverageFixture[4].weight = 0;
        refresh();
        assert.doesNotMatch(elements.summaryCoverage.textContent, /Bez odczytów sensorów:/);
    } finally {
        sandbox.beforeEmptyCoverage = prior;
        vm.runInContext('AppState.hives = beforeEmptyCoverage', sandbox);
        delete sandbox.beforeEmptyCoverage;
        delete sandbox.emptyCoverageFixture;
    }
}]);

tests.push(['overview counts all empty received records but does not count a missing snapshot', () => {
    const prior = vm.runInContext('[AppState.hives, AppState.hiveSnapshotAvailable]', sandbox);
    sandbox.fullEmptyFixture = [{hive_id: 'P'}, {hive_id: 'Q'}];
    try {
        vm.runInContext('AppState.hives = fullEmptyFixture; AppState.hiveSnapshotAvailable = true; updateSummaryMetrics(1000)', sandbox);
        assert.match(elements.summaryCoverage.textContent, /Bez odczytów sensorów: 2 z 2 odebranych uli/);
        assert.equal(elements.avgTemp.textContent, '--');
        vm.runInContext('AppState.hives = []; AppState.hiveSnapshotAvailable = true; updateSummaryMetrics(1000)', sandbox);
        assert.doesNotMatch(elements.summaryCoverage.textContent, /Bez odczytów sensorów:/);
        assert.match(elements.summaryCoverage.textContent, /nie zwrócił żadnego ula/);
        vm.runInContext('AppState.hiveSnapshotAvailable = false; updateSummaryMetrics(1000)', sandbox);
        assert.doesNotMatch(elements.summaryCoverage.textContent, /Bez odczytów sensorów:/);
    } finally {
        sandbox.beforeFullEmpty = prior;
        vm.runInContext('[AppState.hives, AppState.hiveSnapshotAvailable] = beforeFullEmpty', sandbox);
        delete sandbox.beforeFullEmpty;
        delete sandbox.fullEmptyFixture;
    }
}]);

tests.push(['summary does not display a non-finite weight total from finite readings', () => {
    const snapshot = vm.runInContext('[AppState.hives, AppState.hiveSnapshotAvailable]', sandbox);
    sandbox.weightRangeFixture = [
        { hive_id: 'P', weight: Number.MAX_VALUE, temperature: 0 },
        { hive_id: 'Q', weight: Number.MAX_VALUE, temperature: 20 },
    ];
    try {
        const refresh = () => vm.runInContext(
            'AppState.hives = weightRangeFixture; AppState.hiveSnapshotAvailable = true; updateSummaryMetrics()', sandbox
        );
        refresh();
        assert.equal(elements.totalWeight.textContent, '--');
        assert.equal(elements.avgTemp.textContent, '10.0');
        assert.match(elements.summaryCoverage.textContent, /Łączna waga poza zakresem obliczeń/);
        sandbox.weightRangeFixture[0].weight = 0;
        sandbox.weightRangeFixture[1].weight = 2.5;
        refresh();
        assert.equal(elements.totalWeight.textContent, '2.50');
        assert.doesNotMatch(elements.summaryCoverage.textContent, /Łączna waga poza zakresem obliczeń/);
        sandbox.weightRangeFixture[1].weight = 0;
        refresh();
        assert.equal(elements.totalWeight.textContent, '0.00');
    } finally {
        sandbox.weightPrior = snapshot;
        vm.runInContext('[AppState.hives, AppState.hiveSnapshotAvailable] = weightPrior', sandbox);
        delete sandbox.weightRangeFixture;
        delete sandbox.weightPrior;
    }
}]);

tests.push(['mean temperature stays finite when the intermediate sum overflows', () => {
    const prior = vm.runInContext('[AppState.hives, AppState.hiveSnapshotAvailable]', sandbox);
    const max = Number.MAX_VALUE;
    try {
        for (const [values, expected] of [
            [[max, max], max], [[-max, -max], -max],
            [[max, max, -max, -max], 0], [[0, 0], 0], [[null, 0], 0]
        ]) {
            sandbox.temperatureRangeFixture = values.map(temperature => ({temperature}));
            vm.runInContext('AppState.hives = temperatureRangeFixture; updateSummaryMetrics()', sandbox);
            assert.equal(elements.avgTemp.textContent, expected.toFixed(1));
        }
    } finally {
        sandbox.beforeTemperatureRange = prior;
        vm.runInContext('[AppState.hives, AppState.hiveSnapshotAvailable] = beforeTemperatureRange', sandbox);
        delete sandbox.beforeTemperatureRange;
        delete sandbox.temperatureRangeFixture;
    }
}]);

tests.push(['weight summary recovers a finite signed total after intermediate overflow', () => {
    const prior = vm.runInContext('[AppState.hives, AppState.hiveSnapshotAvailable]', sandbox);
    const max = Number.MAX_VALUE;
    try {
        for (const [weights, expected] of [
            [[max, max, -max], max],
            [[max, max, -max, -max], 0],
            [[-max, -max, max], -max],
            [[max, max, -max, max], null],
        ]) {
            sandbox.signedWeightFixture = weights.map(weight => ({weight}));
            vm.runInContext(
                'AppState.hives = signedWeightFixture; AppState.hiveSnapshotAvailable = true; updateSummaryMetrics()', sandbox
            );
            assert.equal(elements.totalWeight.textContent, expected === null ? '--' : expected.toFixed(2));
            assert.equal(elements.summaryCoverage.textContent.includes('Łączna waga poza zakresem obliczeń'),
                expected === null);
        }
    } finally {
        sandbox.beforeSignedWeight = prior;
        vm.runInContext('[AppState.hives, AppState.hiveSnapshotAvailable] = beforeSignedWeight', sandbox);
        delete sandbox.beforeSignedWeight;
        delete sandbox.signedWeightFixture;
    }
}]);

tests.push(['a missing or invalid saved temperature threshold does not hide an alert', () => {
    const initial = vm.runInContext('CONFIG.settings.alertThreshold', sandbox);
    try {
        for (const invalid of [null, '', 'not a temperature', false]) {
            sandbox.localStorage = { getItem() { return JSON.stringify({alertThreshold: invalid}); } };
            vm.runInContext('loadLocalPreferences()', sandbox);
            assert.equal(vm.runInContext('CONFIG.settings.alertThreshold', sandbox), initial);
            assert.equal(observe([{temperature: initial + 1}]).alertsCount, 1);
            assert.equal(observe([{temperature: initial}]).alertsCount, 0);
        }
        sandbox.localStorage = { getItem() { return JSON.stringify({alertThreshold: 0}); } };
        vm.runInContext('loadLocalPreferences()', sandbox);
        assert.equal(vm.runInContext('CONFIG.settings.alertThreshold', sandbox), 0);
        assert.equal(observe([{temperature: 1}]).alertsCount, 1);
    } finally {
        sandbox.beforeAlertThreshold = initial;
        vm.runInContext('CONFIG.settings.alertThreshold = beforeAlertThreshold', sandbox);
        delete sandbox.beforeAlertThreshold;
        delete sandbox.localStorage;
    }
}]);

tests.push(['an empty threshold leaves the previous local settings and alert count intact', () => {
    let save;
    const initial = vm.runInContext('[CONFIG.settings.alertThreshold, CONFIG.settings.refreshInterval, CONFIG.refreshInterval]', sandbox);
    elements.settingsForm = { addEventListener(name, callback) { if (name === 'submit') save = callback; } };
    elements.refreshInterval = { value: '45' };
    elements.alertThreshold = { value: '', valueAsNumber: NaN };
    const writes = [];
    sandbox.localStorage = { setItem(...args) { writes.push(args); } };
    try {
        vm.runInContext('initSettings()', sandbox);
        sandbox.performance = { now() { return 1000; } };
        sandbox.setInterval = () => 1;
        save({preventDefault() {}});
        assert.deepEqual(writes, []);
        assert.equal(vm.runInContext('CONFIG.settings.alertThreshold', sandbox), initial[0]);
        assert.equal(vm.runInContext('CONFIG.settings.refreshInterval', sandbox), initial[1]);
        assert.equal(observe([{temperature: initial[0] + 1}]).alertsCount, 1);
        assert.match(sandbox.lastAlert, /Ustawień nie zapisano/);
    } finally {
        sandbox.beforeAlertSettings = initial;
        vm.runInContext('[CONFIG.settings.alertThreshold, CONFIG.settings.refreshInterval, CONFIG.refreshInterval] = beforeAlertSettings', sandbox);
        delete sandbox.beforeAlertSettings;
        delete sandbox.localStorage;
        delete sandbox.performance;
        delete sandbox.setInterval;
        for (const id of ['settingsForm', 'refreshInterval', 'alertThreshold']) delete elements[id];
    }
}]);

async function main() {
    let failures = 0;
    for (const [name, run] of tests) {
        try {
            await run();
            console.log('PASS', name);
        } catch (error) {
            failures++;
            console.error('FAIL', name, error.message);
        }
    }
    process.exitCode = failures ? 1 : 0;
}
main();
