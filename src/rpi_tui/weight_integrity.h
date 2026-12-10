#pragma once

// HX711 raw ADC counts are not kilograms. Publish mass metrics only if the
// upstream measurement explicitly provides a calibrated weight in kg.
#include "apiary_collector_types.h"
#include <cmath>

namespace apiary {

inline bool hasCalibratedWeight(const HiveData& data) {
    return data.weight_calibrated_available &&
           std::isfinite(data.weight) && data.weight >= 0.0f;
}

inline void setCalibratedWeightSingleSample(HiveData& data) {
    if (!hasCalibratedWeight(data)) {
        // Leave the zero-initialized statistical fields unavailable. In
        // particular, do not synthesize rates, forecasts or colony metrics
        // from raw ADC counts or one calibrated sample.
        return;
    }
    data.hx711_current = data.weight;
    data.hx711_mean = data.weight;
    data.hx711_min = data.weight;
    data.hx711_max = data.weight;
    data.hx711_median = data.weight;
}

} // namespace apiary
