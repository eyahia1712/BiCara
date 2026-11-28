// SPDX-License-Identifier: Apache-2.0
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"

esp_err_t sb_audio_init(void);
esp_err_t sb_audio_play(const uint8_t *pcm, size_t size);
void sb_audio_stop(void);
bool sb_audio_speaking(void);
