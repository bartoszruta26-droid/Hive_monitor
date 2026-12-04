const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ids = ['totalHives', 'onlineHives', 'avgTemp', 'avgHumidity',
    'totalWeight', 'alertsCount'];
const elements = Object.fromEntries(ids.map(id => [id, { style: {} }]));
const sandbox = vm.createContext({
    console,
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

const tests = [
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
let failures = 0;
for (const [name, run] of tests) {
    try {
        run();
        console.log('PASS', name);
    } catch (error) {
        failures++;
        console.error('FAIL', name, error.message);
    }
}
process.exitCode = failures ? 1 : 0;
