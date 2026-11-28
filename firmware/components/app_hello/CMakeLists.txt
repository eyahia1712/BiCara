idf_component_register(SRCS "app_hello.c" "sb_audio.c"
    INCLUDE_DIRS "include"
    REQUIRES esp-gsp
    PRIV_REQUIRES esp_iris esp-mosaico-bsp mosaico_module_camera esp_driver_jpeg esp_timer log espressif__esp_codec_dev app_update esp_system)
include("${MOSAICO_UTILS_ROOT}/mosaico-tools/cmake/gsp_bundle.cmake")
mosaico_gsp_add_ui_bundle(${COMPONENT_LIB} "ui/main.json")
