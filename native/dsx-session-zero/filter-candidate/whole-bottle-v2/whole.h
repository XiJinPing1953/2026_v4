#ifndef DSX_WHOLE_H
#define DSX_WHOLE_H
#include <stdint.h>

enum { DSX_WEIGHT_WINDOW = 24, DSX_TREND_WINDOW = 16, DSX_RAW_WINDOW = 4 };
typedef struct {
    uint32_t last_time;
    uint16_t sequence;
    unsigned char has_sample, raw_count, raw_head, trend_count, trend_head;
    unsigned char weight_head, impact_left, smooth_left;
    signed char previous_direction;
    float gain_g_per_count, grams, estimate;
    float raw[DSX_RAW_WINDOW], centers[DSX_TREND_WINDOW], weights[DSX_WEIGHT_WINDOW];
} dsx_whole;

int dsx_whole_fresh(const dsx_whole *s, uint32_t time_ms);
void dsx_whole_feed(dsx_whole *s, uint32_t time_ms, uint16_t sequence,
                    int32_t adc_delta, float grams_per_count, int valid);
#endif
