#include "weight_integrity.h"

#include <cmath>
#include <iostream>
#include <limits>

static int failures = 0;
static void check(bool result, const char* message) {
    if (!result) {
        ++failures;
        std::cerr << "FAIL: " << message << '\n';
    }
}

int main() {
    HiveData raw;
    raw.weight_raw = 480000L;
    apiary::setCalibratedWeightSingleSample(raw);
    check(!apiary::hasCalibratedWeight(raw), "raw ADC counts are not kg");
    check(raw.hx711_current == 0.0f, "raw counts do not create a kg measurement");
    check(raw.hx711_forecast_24h == 0.0f, "raw counts do not fabricate forecasts");
    check(raw.hx711_starvation_risk == 0.0f, "raw counts do not fabricate risk");

    HiveData calibrated;
    calibrated.weight_raw = 480000L;
    calibrated.weight = 43.25f;
    calibrated.weight_calibrated_available = true;
    apiary::setCalibratedWeightSingleSample(calibrated);
    check(apiary::hasCalibratedWeight(calibrated), "explicit kg measurement accepted");
    check(calibrated.hx711_current == 43.25f, "kg measurement preserved");
    check(calibrated.hx711_mean == 43.25f, "single sample mean");
    check(calibrated.hx711_forecast_24h == 0.0f, "one sample does not predict trend");

    HiveData invalid;
    invalid.weight_calibrated_available = true;
    invalid.weight = std::numeric_limits<float>::infinity();
    apiary::setCalibratedWeightSingleSample(invalid);
    check(!apiary::hasCalibratedWeight(invalid), "nonfinite kg rejected");
    check(invalid.hx711_current == 0.0f, "nonfinite kg does not enter metrics");

    invalid.weight = -1.0f;
    apiary::setCalibratedWeightSingleSample(invalid);
    check(!apiary::hasCalibratedWeight(invalid), "negative kg rejected");
    return failures ? 1 : 0;
}
