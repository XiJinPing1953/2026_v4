#include "whole.h"

static float magnitude(float x) { return x < 0.f ? -x : x; }

int dsx_whole_fresh(const dsx_whole *s, uint32_t time_ms) {
    return s->has_sample && time_ms - s->last_time <= 500;
}

/* Four measurements support the short mean and an independent check for
   smooth changes. Both use the same unfiltered conversions. */
static float raw_ago(const dsx_whole *s, unsigned age) {
    return s->raw[(s->raw_head + DSX_RAW_WINDOW - 1 - age) % DSX_RAW_WINDOW];
}

static float update_center(dsx_whole *s, float raw) {
    s->raw[s->raw_head] = raw;
    s->raw_head = (s->raw_head + 1) % DSX_RAW_WINDOW;
    if (s->raw_count < DSX_RAW_WINDOW) ++s->raw_count;
    unsigned take = s->raw_count < 3 ? s->raw_count : 3;
    float sum = 0.f;
    for (unsigned i=0; i<take; ++i) sum += raw_ago(s, i) - raw;
    return raw + sum / take;
}

static int trend_changed(dsx_whole *s, float center) {
    s->centers[s->trend_head] = center;
    s->trend_head = (s->trend_head + 1) % DSX_TREND_WINDOW;
    if (s->trend_count < DSX_TREND_WINDOW) ++s->trend_count;
    if (s->trend_count < DSX_TREND_WINDOW) return 0;
    float change = 0.f;
    for (unsigned i=0; i<8; ++i) {
        change += s->centers[(s->trend_head+i+8) % DSX_TREND_WINDOW]
                - s->centers[(s->trend_head+i) % DSX_TREND_WINDOW];
    }
    return magnitude(change) > 8.f * 170.f;
}

static int smooth_motion(const dsx_whole *s) {
    if (s->raw_count < DSX_RAW_WINDOW) return 0;
    float a = raw_ago(s,2) - raw_ago(s,3);
    float b = raw_ago(s,1) - raw_ago(s,2);
    float c = raw_ago(s,0) - raw_ago(s,1);
    float net = magnitude(a+b+c);
    return net > 60.f && magnitude(a-b) < 15.f && magnitude(b-c) < 15.f &&
        net > .9f * (magnitude(a) + magnitude(b) + magnitude(c));
}

void dsx_whole_feed(dsx_whole *s, uint32_t now, uint16_t sequence,
                    int32_t adc_delta, float gain, int valid) {
    if (!valid || !(gain>0.f && gain<=1000.f) ||
            adc_delta<=-8388608 || adc_delta>=8388607) {
        s->has_sample=0;
        return;
    }
    int same_session = s->has_sample && s->gain_g_per_count==gain;
    if (same_session && sequence==s->sequence) return;
    uint32_t elapsed = now-s->last_time;
    int reset = !same_session || !elapsed || elapsed>500 ||
        (uint16_t)(sequence-s->sequence)!=1;
    float raw = (float)adc_delta * gain;
    int impact = reset || magnitude(raw-raw_ago(s,0))>3000.f;
    if (reset) {
        s->raw_head=s->raw_count=s->smooth_left=0;
        s->previous_direction=0;
    }
    if (impact) {
        s->trend_count=s->trend_head=0;
        s->impact_left=5;
    } else if (s->impact_left) --s->impact_left;

    float center = update_center(s,raw);
    float delta = center-s->estimate;
    int trend = trend_changed(s,center) && magnitude(delta)>=250.f;
    int direction = delta>2000.f ? 1 : delta < -2000.f ? -1 : 0;
    if (reset || trend || magnitude(delta)>16000.f ||
            (direction && direction==s->previous_direction)) {
        for (unsigned i=0;i<DSX_WEIGHT_WINDOW;++i) s->weights[i]=center;
        s->weight_head=0;
        s->estimate=center;
        direction=0;
    } else {
        /* A single impulse contributes a limited displacement. Independent
           subsequent measurements continue to move the window and output. */
        float bounded = delta>500.f ? 500.f : delta < -500.f ? -500.f : delta;
        float newest = s->estimate + bounded;
        s->weights[s->weight_head]=newest;
        s->weight_head=(s->weight_head+1) % DSX_WEIGHT_WINDOW;
        float sum=0.f;
        for (unsigned i=0;i<DSX_WEIGHT_WINDOW;++i) sum+=s->weights[i]-newest;
        s->estimate=newest + .92f*sum/DSX_WEIGHT_WINDOW;
    }
    if (s->smooth_left) --s->smooth_left;
    if (smooth_motion(s)) s->smooth_left=2;
    /* A changing physical load can leave the previous stable mass instantly.
       Publish the live reading while the short estimate catches a large jump. */
    int bypass = s->smooth_left || (s->impact_left && magnitude(raw-s->estimate)>1500.f);
    s->grams = bypass ? raw : s->estimate;
    s->previous_direction = (signed char)direction;
    s->has_sample=1;
    s->sequence=sequence;
    s->gain_g_per_count=gain;
    s->last_time=now;
}
