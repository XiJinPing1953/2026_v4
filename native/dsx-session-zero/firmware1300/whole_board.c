/* Runtime integration for the exact DSX1300 bench08 application. The original
 * acquisition, calibration, raw diagnostics and zero/lock workers still run. */
#include <stdint.h>
#include "whole.h"

#define BYTE(a) (*(volatile uint8_t *)(uintptr_t)(a))
#define WORD(a) (*(volatile uint16_t *)(uintptr_t)(a))
#define LONG(a) (*(volatile uint32_t *)(uintptr_t)(a))
#define REAL(a) (*(volatile float *)(uintptr_t)(a))
#define ORIGINAL(a) (((void (*)(void))(uintptr_t)((a) | 1u))())
#define ADC 0x20000608u
#define TICK LONG(0x200005e0u)
#define SEQUENCE WORD(0x200006f0u)
#define OVERFLOW (BYTE(0x200006f2u) & 4u)
#define UART_STATUS BYTE(0x20000ae5u)

typedef struct {
    dsx_whole whole;
    float estimate, covariance;
    uint32_t zero, gain_bits;
    uint16_t observed;
    uint8_t initialized;
} board_filter;

/* NOLOAD range in the original reset zero-fill region. */
static board_filter filter;

static unsigned boot_state(void) {
    return (BYTE(0x20000828u + 38u + 2u * 59u) >> 2) & 3u;
}

/* Parameters are local to the added filter. They do not write the original
 * calibration or the original chain's persisted Q/R values. */
static void update_kalman(float grams, uint32_t elapsed, int reset) {
    const float q = 100.f / 10000.f, r = 10.f / 1000.f;
    if (reset) {
        filter.estimate = grams;
        filter.covariance = r;
    } else {
        float predicted = filter.covariance + q * ((float)elapsed / 160.f);
        float gain = predicted / (predicted + r);
        float estimated = filter.estimate + gain * (grams - filter.estimate);
        filter.covariance = (1.f - gain) * predicted;
        float low = grams - 25.f, high = grams + 25.f;
        filter.estimate = estimated < low ? low : (estimated > high ? high : estimated);
    }
}

void whole_board_measure(void) {
    ORIGINAL(0x080179e8u);
    const uint32_t now = TICK, zero = LONG(ADC + 64u), gain_bits = LONG(ADC + 72u);
    const uint16_t sequence = SEQUENCE;
    const int32_t raw = (int32_t)LONG(ADC + 24u);
    int changed = filter.zero != zero || filter.gain_bits != gain_bits;
    if (!filter.initialized || boot_state() != 1 || OVERFLOW ||
        raw <= -8388608 || raw >= 8388607 || (int32_t)zero <= -8388608 ||
        (int32_t)zero >= 8388607 || gain_bits < 0x00800000u || gain_bits > 0x3f800000u) {
        filter.whole.has_sample = 0;
        filter.initialized = 1;
        filter.observed = sequence;
        filter.zero = zero;
        filter.gain_bits = gain_bits;
        return;
    }
    if (changed) {
        filter.whole.has_sample = 0;
        filter.zero = zero;
        filter.gain_bits = gain_bits;
    }

    /* Even repeated main-loop calls run the OEM calculation, which refreshed
     * ADC+52 above. Republish the current result without advancing filter time
     * until the hardware conversion sequence changes. */
    if (filter.observed != sequence) {
        filter.observed = sequence;
        uint32_t elapsed = now - filter.whole.last_time;
        int reset = !filter.whole.has_sample || !elapsed || elapsed > 500 ||
                    (uint16_t)(sequence - filter.whole.sequence) != 1;
        dsx_whole_feed(&filter.whole, now, sequence, raw - (int32_t)zero,
                       REAL(ADC + 72u) * 1000.f, 1);
        if (filter.whole.has_sample)
            update_kalman(filter.whole.grams, elapsed, reset);
    }
    if (dsx_whole_fresh(&filter.whole, now))
        REAL(ADC + 52u) = filter.estimate / 1000.f;
}

/* The OEM ready notifier retains its original boot and calibration-status
 * priority. A timeout or overflow must never produce a newly valid BLE sample.
 * Recheck the working zero and gain in case a command changed them between
 * acquisition and transmission. */
void whole_board_publish(void) {
    uint8_t saved = UART_STATUS;
    if (!saved && boot_state() == 1 &&
        (OVERFLOW || filter.zero != LONG(ADC + 64u) ||
         filter.gain_bits != LONG(ADC + 72u) || !dsx_whole_fresh(&filter.whole, TICK)))
        UART_STATUS = 0xe4;
    ORIGINAL(0x0801796cu);
    UART_STATUS = saved;
}
