// SPDX-License-Identifier: Apache-2.0
// BiCara device audio over USB (ESP-Iris):
//  - Microphone: 16 kHz mono s16le, streamed to the host on the ESP-Iris AUDIO channel
//    (100 ms chunks) whenever the host subscribes. Muted while the speaker plays (no echo).
//  - Speaker: host pushes 16 kHz mono s16le PCM with RPC 0x5B01/3; buffered and played.
#include "sb_audio.h"

#include <string.h>
#include "bsp/esp_mosaico.h"
#include "esp_codec_dev.h"
#include "esp_heap_caps.h"
#include "esp_iris.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/stream_buffer.h"
#include "freertos/task.h"

#define SB_RATE        16000
#define SB_CH          2                      /* codec runs stereo; we use mono */
#define SB_MIC_SAMPLES 1600                   /* 100 ms */
#define SB_PLAY_SAMPLES 320                   /* 20 ms */
#define SB_PLAY_BUFFER (SB_RATE * 2 * 12)     /* 12 s of mono PCM */
#define SB_ECHO_HOLD_US (400 * 1000)

static const char *TAG = "sb_audio";
static esp_codec_dev_handle_t s_mic, s_spk;
static StreamBufferHandle_t s_play;
static volatile int64_t s_last_play_us;
static volatile bool s_ready;
static uint32_t s_mic_frame;

bool sb_audio_speaking(void)
{
    return s_play && (xStreamBufferBytesAvailable(s_play) > 0 ||
                      esp_timer_get_time() - s_last_play_us < SB_ECHO_HOLD_US);
}

static void mic_task(void *arg)
{
    (void)arg;
    int16_t *stereo = heap_caps_malloc(SB_MIC_SAMPLES * SB_CH * sizeof(int16_t), MALLOC_CAP_SPIRAM);
    int16_t *mono = heap_caps_malloc(SB_MIC_SAMPLES * sizeof(int16_t), MALLOC_CAP_SPIRAM);
    if (!stereo || !mono) {
        vTaskDelete(NULL);
        return;
    }
    while (true) {
        if (esp_codec_dev_read(s_mic, stereo, SB_MIC_SAMPLES * SB_CH * sizeof(int16_t)) != ESP_CODEC_DEV_OK) {
            vTaskDelay(pdMS_TO_TICKS(20));
            continue;
        }
        if (!esp_iris_media_is_streaming(ESP_IRIS_CHANNEL_AUDIO)) {
            continue;
        }
        const bool mute = sb_audio_speaking();
        for (int i = 0; i < SB_MIC_SAMPLES; ++i) {
            mono[i] = mute ? 0 : stereo[i * SB_CH]; /* left = ADC */
        }
        const esp_iris_media_desc_t desc = {
            .width = SB_RATE, .height = 1, .format = ESP_IRIS_AUDIO_FORMAT_PCM_S16LE,
        };
        esp_iris_media_submit(ESP_IRIS_CHANNEL_AUDIO, &desc, s_mic_frame++, 0, mono,
                              SB_MIC_SAMPLES * sizeof(int16_t));
    }
}

static void play_task(void *arg)
{
    (void)arg;
    int16_t mono[SB_PLAY_SAMPLES];
    int16_t stereo[SB_PLAY_SAMPLES * SB_CH];
    while (true) {
        size_t got = xStreamBufferReceive(s_play, mono, sizeof(mono), pdMS_TO_TICKS(50));
        if (got == 0) {
            continue;
        }
        const size_t n = got / sizeof(int16_t);
        for (size_t i = 0; i < n; ++i) {
            stereo[i * 2] = stereo[i * 2 + 1] = mono[i];
        }
        esp_codec_dev_write(s_spk, stereo, (int)(n * SB_CH * sizeof(int16_t)));
        s_last_play_us = esp_timer_get_time();
    }
}

esp_err_t sb_audio_play(const uint8_t *pcm, size_t size)
{
    if (!s_ready) {
        return ESP_ERR_INVALID_STATE;
    }
    size &= ~(size_t)1;
    s_last_play_us = esp_timer_get_time();
    xStreamBufferSend(s_play, pcm, size, 0); /* drop overflow rather than block Iris */
    return ESP_OK;
}

void sb_audio_stop(void)
{
    if (s_play) {
        xStreamBufferReset(s_play);
    }
}

esp_err_t sb_audio_init(void)
{
    s_mic = bsp_audio_codec_microphone_init();
    s_spk = bsp_audio_codec_speaker_init();
    if (!s_mic || !s_spk) {
        ESP_LOGE(TAG, "codec init failed");
        return ESP_FAIL;
    }
    esp_codec_dev_sample_info_t info = {
        .bits_per_sample = 16, .channel = SB_CH, .channel_mask = 0, .sample_rate = SB_RATE,
    };
    if (esp_codec_dev_open(s_mic, &info) != ESP_CODEC_DEV_OK ||
        esp_codec_dev_open(s_spk, &info) != ESP_CODEC_DEV_OK) {
        ESP_LOGE(TAG, "codec open failed");
        return ESP_FAIL;
    }
    esp_codec_dev_set_in_gain(s_mic, 30.0f);
    esp_codec_dev_set_out_vol(s_spk, 70);
    s_play = xStreamBufferCreateWithCaps(SB_PLAY_BUFFER, 1, MALLOC_CAP_SPIRAM);
    if (!s_play) {
        return ESP_ERR_NO_MEM;
    }
    s_ready = true;
    xTaskCreate(play_task, "sb_play", 6144, NULL, 6, NULL);
    xTaskCreate(mic_task, "sb_mic", 4096, NULL, 5, NULL);
    ESP_LOGI(TAG, "audio ready: %d Hz", SB_RATE);
    return ESP_OK;
}
