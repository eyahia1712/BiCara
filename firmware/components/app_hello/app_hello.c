// SPDX-License-Identifier: Apache-2.0
// BiCara device controller for ESP-Mosaico.
//  - RPC 0x5B01/1 "show": "<from>\n<GLOSS WORDS>\n<caption>" -> animates signs on screen
//  - RPC 0x5B01/2 "buzz": "<ms>" -> haptic pulse
//  - Camera module (left slot): served to the host as JPEG through the ESP-Iris
//    screen backend, so the laptop pulls live frames over USB.
#include "app_hello.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "bsp/motor.h"
#include "bsp/power.h"
#include "bundle_gsp.h"
#include "driver/jpeg_encode.h"
#include "esp_iris.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "esp_ota_ops.h"
#include "esp_system.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "linux/videodev2.h"
#include "mosaico_module_camera.h"
#include "sb_audio.h"

#define SB_SERVICE      0x5B01
#define SB_METHOD_SHOW  1
#define SB_METHOD_BUZZ  2
#define SB_METHOD_AUDIO 3
#define SB_METHOD_STOP  4
#define SB_MAX_WORDS    16
#define SB_WORD_LEN     24
#define SB_STEP_MS      1600
#define SB_JPEG_QUALITY 45

static const char *TAG = "bicara";

struct app_hello {
    esp_gsp_handle_t ui;
    SemaphoreHandle_t lock;
    char words[SB_MAX_WORDS][SB_WORD_LEN];
    int count;
    int index;
    void *timer;
    uint32_t shows;
    esp_timer_handle_t motor_off;
    bool motor_ok;
    /* camera */
    mosaico_camera_handle_t camera;
    jpeg_encoder_handle_t jpeg;
    uint8_t *jpeg_buf;
    size_t jpeg_cap;
    uint32_t jpeg_size;
    uint32_t cam_w, cam_h;
    SemaphoreHandle_t cam_lock;
    esp_gsp_err_t last_error;
};

static struct app_hello *s_app;

static void remember(esp_gsp_err_t err)
{
    if (err != ESP_GSP_OK && s_app) {
        s_app->last_error = err;
    }
}

/* ------------------------------------------------------------------ haptics */
static void motor_off_cb(void *arg)
{
    (void)arg;
    bsp_motor_set(false);
}

static void buzz(uint32_t ms)
{
    if (!s_app->motor_ok || ms == 0) {
        return;
    }
    if (ms > 1000) {
        ms = 1000;
    }
    esp_timer_stop(s_app->motor_off);
    bsp_motor_set(true);
    esp_timer_start_once(s_app->motor_off, (uint64_t)ms * 1000ULL);
}

/* ------------------------------------------------------------------ sign display */
static void render_current(void)
{
    struct app_hello *a = s_app;
    if (a->count == 0) {
        return;
    }
    const char *w = a->words[a->index];
    char hint[64];
    const char *show = w;
    if (strncmp(w, "FS-", 3) == 0) {
        show = w + 3;
        /* Fingerspell: A-I-S-Y-A-H */
        size_t n = (size_t)snprintf(hint, sizeof(hint), "Fingerspell: ");
        for (const char *p = show; *p && n + 3 < sizeof(hint); ++p) {
            hint[n++] = *p;
            if (p[1]) {
                hint[n++] = '-';
            }
        }
        hint[n] = '\0';
    } else {
        snprintf(hint, sizeof(hint), "Sign %d of %d", a->index + 1, a->count);
    }
    remember(gsp_sign_word_set_text(a->ui, show));
    remember(gsp_sign_hint_set_text(a->ui, hint));

    /* Sequence line with the current word in brackets. */
    char seq[96] = "";
    size_t len = 0;
    for (int i = 0; i < a->count && len < sizeof(seq) - 1; ++i) {
        const char *word = strncmp(a->words[i], "FS-", 3) == 0 ? a->words[i] + 3 : a->words[i];
        len += (size_t)snprintf(seq + len, sizeof(seq) - len, i == a->index ? "[%s]%s" : "%s%s",
                                word, i + 1 < a->count ? " " : "");
    }
    if (len > 38) {
        seq[38] = '\0';
        seq[35] = seq[36] = seq[37] = '.';
    }
    remember(gsp_sign_seq_set_text(a->ui, seq));
    char prog[24];
    snprintf(prog, sizeof(prog), "%d / %d", a->index + 1, a->count);
    remember(gsp_sign_prog_set_text(a->ui, prog));
}

static void step_cb(esp_gsp_handle_t ui, void *ctx)
{
    (void)ui;
    struct app_hello *a = ctx;
    if (xSemaphoreTake(a->lock, 0) != pdTRUE) {
        return;
    }
    if (a->index + 1 < a->count) {
        a->index++;
        render_current();
        buzz(40);
    }
    xSemaphoreGive(a->lock);
}

static void split_caption(const char *cap, char *l1, char *l2, size_t n)
{
    const size_t max = 40;
    size_t len = strlen(cap);
    if (len <= max) {
        snprintf(l1, n, "%.60s", cap);
        l2[0] = '\0';
        return;
    }
    size_t cut = max;
    while (cut > 10 && cap[cut] != ' ') {
        cut--;
    }
    snprintf(l1, n, "%.*s", (int)cut, cap);
    const char *rest = cap + cut + (cap[cut] == ' ' ? 1 : 0);
    if (strlen(rest) > max) {
        snprintf(l2, n, "%.*s...", (int)(max - 3), rest);
    } else {
        snprintf(l2, n, "%.60s", rest);
    }
}

static void apply_show(struct app_hello *a, char *buf)
{

    char *from = buf;
    char *gloss = strchr(from, '\n');
    char *caption = NULL;
    if (gloss) {
        *gloss++ = '\0';
        caption = strchr(gloss, '\n');
        if (caption) {
            *caption++ = '\0';
        }
    } else {
        gloss = from;
        from = "";
    }

    xSemaphoreTake(a->lock, portMAX_DELAY);
    a->count = 0;
    a->index = 0;
    char *save = NULL;
    for (char *tok = strtok_r(gloss, " ", &save); tok && a->count < SB_MAX_WORDS;
         tok = strtok_r(NULL, " ", &save)) {
        snprintf(a->words[a->count++], SB_WORD_LEN, "%s", tok);
    }
    a->shows++;
    char from_line[64];
    snprintf(from_line, sizeof(from_line), "%.63s", (from && *from) ? from : "Heard");
    remember(gsp_sign_from_set_text(a->ui, from_line));
    char l1[64], l2[64];
    split_caption(caption ? caption : "", l1, l2, sizeof(l1));
    remember(gsp_sign_cap1_set_text(a->ui, l1));
    remember(gsp_sign_cap2_set_text(a->ui, l2));
    remember(gsp_sign_status_set_text(a->ui, "Signing"));
    if (a->count == 0) {
        remember(gsp_sign_word_set_text(a->ui, "..."));
        remember(gsp_sign_seq_set_text(a->ui, ""));
        remember(gsp_sign_prog_set_text(a->ui, ""));
    } else {
        render_current();
    }
    if (!a->timer) {
        a->timer = esp_gsp_timer_create(a->ui, SB_STEP_MS, step_cb, a);
    }
    xSemaphoreGive(a->lock);
    buzz(120);
}

static char s_pending[480];
static portMUX_TYPE s_pending_mux = portMUX_INITIALIZER_UNLOCKED;
static TaskHandle_t s_ui_task;

static void ui_task(void *arg)
{
    struct app_hello *a = arg;
    static char work[sizeof(s_pending)];
    while (true) {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        taskENTER_CRITICAL(&s_pending_mux);
        memcpy(work, s_pending, sizeof(work));
        taskEXIT_CRITICAL(&s_pending_mux);
        apply_show(a, work);
    }
}

/* Runs in the ESP-Iris service task (small stack): copy and hand off only. */
static esp_err_t rpc_show(const esp_iris_rpc_request_t *req, uint8_t *resp, size_t cap,
                          size_t *resp_size, void *ctx)
{
    (void)ctx;
    size_t n = req->payload_size < sizeof(s_pending) - 1 ? req->payload_size : sizeof(s_pending) - 1;
    taskENTER_CRITICAL(&s_pending_mux);
    memcpy(s_pending, req->payload, n);
    s_pending[n] = '\0';
    taskEXIT_CRITICAL(&s_pending_mux);
    if (s_ui_task) {
        xTaskNotifyGive(s_ui_task);
    }
    int len = snprintf((char *)resp, cap, "ok");
    *resp_size = len > 0 ? (size_t)len : 0;
    return ESP_OK;
}

static esp_err_t rpc_buzz(const esp_iris_rpc_request_t *req, uint8_t *resp, size_t cap,
                          size_t *resp_size, void *ctx)
{
    (void)ctx;
    char num[12] = "150";
    size_t n = req->payload_size < sizeof(num) - 1 ? req->payload_size : sizeof(num) - 1;
    if (n) {
        memcpy(num, req->payload, n);
        num[n] = '\0';
    }
    buzz((uint32_t)atoi(num));
    int len = snprintf((char *)resp, cap, "ok");
    *resp_size = len > 0 ? (size_t)len : 0;
    return ESP_OK;
}

static esp_err_t rpc_audio(const esp_iris_rpc_request_t *req, uint8_t *resp, size_t cap,
                           size_t *resp_size, void *ctx)
{
    (void)ctx;
    esp_err_t err = sb_audio_play(req->payload, req->payload_size);
    int len = snprintf((char *)resp, cap, "%s", err == ESP_OK ? "ok" : "noaudio");
    *resp_size = len > 0 ? (size_t)len : 0;
    return ESP_OK;
}

static esp_err_t rpc_stop(const esp_iris_rpc_request_t *req, uint8_t *resp, size_t cap,
                          size_t *resp_size, void *ctx)
{
    (void)req;
    (void)ctx;
    sb_audio_stop();
    int len = snprintf((char *)resp, cap, "ok");
    *resp_size = len > 0 ? (size_t)len : 0;
    return ESP_OK;
}

/* ------------------------------------------------------------------ camera via screen backend */
static esp_err_t capture_jpeg(struct app_hello *a)
{
    mosaico_camera_frame_t frame = {0};
    esp_err_t err = mosaico_camera_get_frame(a->camera, &frame);
    if (err != ESP_OK) {
        return err;
    }
    uint32_t out = 0;
    err = ESP_ERR_NOT_SUPPORTED;
    if (frame.pixel_format == V4L2_PIX_FMT_UYVY && frame.size) {
        const jpeg_encode_cfg_t cfg = {
            .height = frame.height,
            .width = frame.width,
            .src_type = JPEG_ENCODE_IN_FORMAT_YUV422,
            .sub_sample = JPEG_DOWN_SAMPLING_YUV422,
            .image_quality = SB_JPEG_QUALITY,
        };
        err = jpeg_encoder_process(a->jpeg, &cfg, frame.data, frame.size, a->jpeg_buf, a->jpeg_cap, &out);
        a->cam_w = frame.width;
        a->cam_h = frame.height;
    }
    mosaico_camera_return_frame(a->camera, &frame);
    if (err == ESP_OK) {
        a->jpeg_size = out;
    }
    return err;
}

static esp_err_t cam_begin(const esp_iris_media_desc_t *requested, esp_iris_media_desc_t *actual,
                           uint32_t *total_size, void *ctx)
{
    (void)requested;
    struct app_hello *a = ctx;
    if (xSemaphoreTake(a->cam_lock, pdMS_TO_TICKS(200)) != pdTRUE) {
        return ESP_ERR_TIMEOUT;
    }
    esp_err_t err = capture_jpeg(a);
    if (err != ESP_OK) {
        xSemaphoreGive(a->cam_lock);
        return err;
    }
    memset(actual, 0, sizeof(*actual));
    actual->width = (uint16_t)a->cam_w;
    actual->height = (uint16_t)a->cam_h;
    actual->format = ESP_IRIS_PIXEL_FORMAT_JPEG;
    actual->quality = SB_JPEG_QUALITY;
    *total_size = a->jpeg_size;
    return ESP_OK; /* lock released in cam_end */
}

static esp_err_t cam_read(uint32_t offset, uint8_t *out, size_t capacity, size_t *out_size, void *ctx)
{
    struct app_hello *a = ctx;
    if (offset >= a->jpeg_size) {
        *out_size = 0;
        return ESP_OK;
    }
    size_t n = a->jpeg_size - offset;
    if (n > capacity) {
        n = capacity;
    }
    memcpy(out, a->jpeg_buf + offset, n);
    *out_size = n;
    return ESP_OK;
}

static void cam_end(void *ctx)
{
    struct app_hello *a = ctx;
    xSemaphoreGive(a->cam_lock);
}

static void camera_task(void *arg)
{
    struct app_hello *a = arg;
    /* The camera driver turns off a USB pad (GPIO33 = camera D2). Starting it while the
     * host is still enumerating breaks USB on a cold boot, so wait for the PC session. */
    remember(gsp_sign_status_set_text(a->ui, "Waiting for USB"));
    for (int i = 0; i < 200; ++i) {
        esp_iris_status_t st = {0};
        if (esp_iris_get_status(&st) == ESP_OK && st.session_ready) {
            break;
        }
        vTaskDelay(pdMS_TO_TICKS(100));
    }
    vTaskDelay(pdMS_TO_TICKS(800));
    remember(gsp_sign_status_set_text(a->ui, "Starting camera"));
    /* Module slots are powered from the VCC_3V3 rail; turn it on from a cold boot. */
    esp_err_t perr = bsp_power_set_vcc_3v3(true);
    ESP_LOGI(TAG, "module VCC_3V3 on: %s", esp_err_to_name(perr));
    vTaskDelay(pdMS_TO_TICKS(150));
    mosaico_camera_config_t cfg = MOSAICO_CAMERA_DEFAULT_CONFIG();
    cfg.pixel_format = V4L2_PIX_FMT_UYVY;
    cfg.frame_timeout_ms = 4000;   /* SC101IOT can take >1 s for its first frame */
    cfg.buffer_count = 3;
    for (int attempt = 0; attempt < (esp_reset_reason() == ESP_RST_DEEPSLEEP ? 12 : 3); ++attempt) {
        esp_err_t err = mosaico_camera_new(&cfg, &a->camera);
        if (err == ESP_OK) {
            err = mosaico_camera_open(a->camera);
        }
        if (err == ESP_OK) {
            err = mosaico_camera_start_stream(a->camera);
        }
        if (err == ESP_OK) {
            break;
        }
        if (a->camera) {
            mosaico_camera_del(a->camera);
            a->camera = NULL;
        }
        ESP_LOGW(TAG, "camera not ready (%s), retry", esp_err_to_name(err));
        vTaskDelay(pdMS_TO_TICKS(500));
    }
    if (!a->camera && esp_reset_reason() != ESP_RST_DEEPSLEEP) {
        remember(gsp_sign_status_set_text(a->ui, "Resetting camera"));
        for (int i = 0; i < 90; ++i) {
            esp_ota_img_states_t st = ESP_OTA_IMG_UNDEFINED;
            if (esp_ota_get_state_partition(esp_ota_get_running_partition(), &st) != ESP_OK ||
                st != ESP_OTA_IMG_PENDING_VERIFY) {
                break;
            }
            vTaskDelay(pdMS_TO_TICKS(1000));
        }
        ESP_LOGW(TAG, "camera stuck after warm reset: restarting via deep sleep");
        vTaskDelay(pdMS_TO_TICKS(300));
        esp_restart();
    }
    if (!a->camera) {
        remember(gsp_sign_status_set_text(a->ui, sb_audio_init() == ESP_OK ? "No camera" : "No cam/audio"));
        vTaskDelete(NULL);
        return;
    }
    mosaico_camera_info_t info = {0};
    mosaico_camera_get_info(a->camera, &info);
    const jpeg_encode_memory_alloc_cfg_t mem = {.buffer_direction = JPEG_ENC_ALLOC_OUTPUT_BUFFER};
    a->jpeg_buf = jpeg_alloc_encoder_mem(info.frame_buffer_size, &mem, &a->jpeg_cap);
    const jpeg_encode_engine_cfg_t eng = {.timeout_ms = 1000};
    if (!a->jpeg_buf || jpeg_new_encoder_engine(&eng, &a->jpeg) != ESP_OK) {
        remember(gsp_sign_status_set_text(a->ui, "JPEG error"));
        vTaskDelete(NULL);
        return;
    }
    esp_iris_screen_backend_t backend = {
        .begin = cam_begin, .read = cam_read, .end = cam_end, .user_ctx = a,
    };
    esp_err_t err = esp_iris_screen_register(&backend);
    ESP_LOGI(TAG, "camera %ux%u ready, screen backend %s", (unsigned)info.width, (unsigned)info.height,
             esp_err_to_name(err));
    /* Audio after the camera: codec power-up must not disturb camera bring-up. */
    vTaskDelay(pdMS_TO_TICKS(300));
    esp_err_t aerr = sb_audio_init();
    remember(gsp_sign_status_set_text(a->ui, err != ESP_OK ? "Cam busy" : (aerr == ESP_OK ? "Ready" : "Audio error")));
    vTaskDelete(NULL);
}

/* ------------------------------------------------------------------ lifecycle */
esp_gsp_err_t app_hello_create(esp_gsp_handle_t ui, app_hello_handle_t *out_handle)
{
    if (!out_handle || !ui) {
        return ESP_GSP_ERR_INVALID_ARG;
    }
    *out_handle = NULL;
    struct app_hello *a = calloc(1, sizeof(*a));
    if (!a) {
        return ESP_GSP_ERR_NO_MEM;
    }
    a->ui = ui;
    a->lock = xSemaphoreCreateMutex();
    a->cam_lock = xSemaphoreCreateMutex();
    if (!a->lock || !a->cam_lock) {
        free(a);
        return ESP_GSP_ERR_NO_MEM;
    }
    s_app = a;

    /* Motor pin initialised (as in the factory setup) but vibration stays off:
     * motor current spikes made the host drop the USB port. */
    bsp_motor_init();
    a->motor_ok = false;
    const esp_timer_create_args_t targs = {.callback = motor_off_cb, .name = "sb_motor"};
    if (esp_timer_create(&targs, &a->motor_off) != ESP_OK) {
        a->motor_ok = false;
    }

    remember(gsp_sign_word_set_text(ui, "HELLO"));
    remember(gsp_sign_hint_set_text(ui, "Speak near the laptop"));
    remember(gsp_sign_seq_set_text(ui, ""));
    remember(gsp_sign_prog_set_text(ui, ""));
    remember(gsp_sign_cap1_set_text(ui, ""));
    remember(gsp_sign_cap2_set_text(ui, ""));
    remember(gsp_sign_status_set_text(ui, "Starting camera"));

    xTaskCreate(ui_task, "sb_ui", 8192, a, 5, &s_ui_task);
    esp_iris_rpc_register(SB_SERVICE, SB_METHOD_SHOW, rpc_show, a);
    esp_iris_rpc_register(SB_SERVICE, SB_METHOD_BUZZ, rpc_buzz, a);
    esp_iris_rpc_register(SB_SERVICE, SB_METHOD_AUDIO, rpc_audio, a);
    esp_iris_rpc_register(SB_SERVICE, SB_METHOD_STOP, rpc_stop, a);

    xTaskCreate(camera_task, "sb_cam", 6144, a, 4, NULL);
    ESP_LOGI(TAG, "BiCara ready");
    *out_handle = a;
    return ESP_GSP_OK;
}

esp_gsp_err_t app_hello_read(app_hello_handle_t handle, app_hello_snapshot_t *out_snapshot)
{
    if (!handle || !out_snapshot) {
        return ESP_GSP_ERR_INVALID_ARG;
    }
    out_snapshot->count = handle->shows;
    out_snapshot->celebrating = false;
    out_snapshot->last_error = handle->last_error;
    return ESP_GSP_OK;
}

esp_gsp_err_t app_hello_destroy(app_hello_handle_t *handle)
{
    if (!handle || !*handle) {
        return ESP_GSP_ERR_INVALID_ARG;
    }
    /* Device controller lives until reboot. */
    *handle = NULL;
    return ESP_GSP_OK;
}
