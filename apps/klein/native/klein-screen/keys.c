// Key names, and the two keymaps.

#include <linux/input-event-codes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "screen.h"

static const struct {
  const char *code;
  uint16_t key;
} codes[] = {
    {"Escape", KEY_ESC}, {"Enter", KEY_ENTER}, {"Tab", KEY_TAB}, {"Backspace", KEY_BACKSPACE}, {"Space", KEY_SPACE},
    {"Delete", KEY_DELETE}, {"Insert", KEY_INSERT}, {"Home", KEY_HOME}, {"End", KEY_END}, {"PageUp", KEY_PAGEUP}, {"PageDown", KEY_PAGEDOWN},
    {"ArrowUp", KEY_UP}, {"ArrowDown", KEY_DOWN}, {"ArrowLeft", KEY_LEFT}, {"ArrowRight", KEY_RIGHT},
    {"ShiftLeft", KEY_LEFTSHIFT}, {"ShiftRight", KEY_RIGHTSHIFT}, {"ControlLeft", KEY_LEFTCTRL}, {"ControlRight", KEY_RIGHTCTRL},
    {"AltLeft", KEY_LEFTALT}, {"AltRight", KEY_RIGHTALT}, {"MetaLeft", KEY_LEFTMETA}, {"MetaRight", KEY_RIGHTMETA}, {"CapsLock", KEY_CAPSLOCK},
    {"Minus", KEY_MINUS}, {"Equal", KEY_EQUAL}, {"BracketLeft", KEY_LEFTBRACE}, {"BracketRight", KEY_RIGHTBRACE}, {"Semicolon", KEY_SEMICOLON},
    {"Quote", KEY_APOSTROPHE}, {"Backquote", KEY_GRAVE}, {"Backslash", KEY_BACKSLASH}, {"Comma", KEY_COMMA}, {"Period", KEY_DOT},
    {"Slash", KEY_SLASH}, {"IntlBackslash", KEY_102ND}, {"PrintScreen", KEY_SYSRQ}, {"ScrollLock", KEY_SCROLLLOCK}, {"Pause", KEY_PAUSE},
    {"ContextMenu", KEY_COMPOSE}, {"NumpadEnter", KEY_KPENTER}, {"NumpadAdd", KEY_KPPLUS}, {"NumpadSubtract", KEY_KPMINUS},
    {"NumpadMultiply", KEY_KPASTERISK}, {"NumpadDivide", KEY_KPSLASH},
    // Without Num Lock these would be arrows.
    {"NumpadDecimal", KEY_DOT}, {"NumpadEqual", KEY_EQUAL},
    {"AudioVolumeMute", KEY_MUTE}, {"AudioVolumeDown", KEY_VOLUMEDOWN}, {"AudioVolumeUp", KEY_VOLUMEUP}, {"MediaPlayPause", KEY_PLAYPAUSE},
    {"MediaTrackNext", KEY_NEXTSONG}, {"MediaTrackPrevious", KEY_PREVIOUSSONG}, {"MediaStop", KEY_STOPCD},
    {"BrightnessDown", KEY_BRIGHTNESSDOWN}, {"BrightnessUp", KEY_BRIGHTNESSUP},
};

static const uint16_t letters[26] = {KEY_A, KEY_B, KEY_C, KEY_D, KEY_E, KEY_F, KEY_G, KEY_H, KEY_I, KEY_J, KEY_K, KEY_L, KEY_M,
                                     KEY_N, KEY_O, KEY_P, KEY_Q, KEY_R, KEY_S, KEY_T, KEY_U, KEY_V, KEY_W, KEY_X, KEY_Y, KEY_Z};
static const uint16_t functions[24] = {KEY_F1,  KEY_F2,  KEY_F3,  KEY_F4,  KEY_F5,  KEY_F6,  KEY_F7,  KEY_F8,  KEY_F9,  KEY_F10, KEY_F11, KEY_F12,
                                       KEY_F13, KEY_F14, KEY_F15, KEY_F16, KEY_F17, KEY_F18, KEY_F19, KEY_F20, KEY_F21, KEY_F22, KEY_F23, KEY_F24};

static uint32_t digit_key(char digit) { return digit == '0' ? KEY_0 : (uint32_t)(KEY_1 + digit - '1'); }

uint32_t key_of_code(const char *code) {
  size_t length = strlen(code);
  if (length == 4 && strncmp(code, "Key", 3) == 0 && code[3] >= 'A' && code[3] <= 'Z') return letters[code[3] - 'A'];
  if ((length == 6 && strncmp(code, "Digit", 5) == 0) || (length == 7 && strncmp(code, "Numpad", 6) == 0)) {
    char digit = code[length - 1];
    if (digit >= '0' && digit <= '9') return digit_key(digit);
  }
  if (code[0] == 'F' && (length == 2 || length == 3)) {
    int n = atoi(code + 1);
    if (n >= 1 && n <= 24) return functions[n - 1];
  }
  for (size_t i = 0; i < sizeof codes / sizeof *codes; i++)
    if (strcmp(codes[i].code, code) == 0) return codes[i].key;
  return 0;
}

uint32_t key_modifier(uint32_t key) {
  switch (key) {
    case KEY_LEFTSHIFT: case KEY_RIGHTSHIFT: return MOD_SHIFT;
    case KEY_LEFTCTRL: case KEY_RIGHTCTRL: return MOD_CTRL;
    case KEY_LEFTALT: case KEY_RIGHTALT: return MOD_ALT;
    case KEY_LEFTMETA: case KEY_RIGHTMETA: return MOD_LOGO;
    default: return 0;
  }
}

uint32_t key_of_ascii(uint32_t c, bool *shift) {
  static const char plain[] = "1234567890-=[];'`\\,./ ", shifted[] = "!@#$%^&*()_+{}:\"~|<>?";
  static const uint16_t keys[] = {KEY_1, KEY_2, KEY_3, KEY_4, KEY_5, KEY_6, KEY_7, KEY_8, KEY_9, KEY_0, KEY_MINUS, KEY_EQUAL, KEY_LEFTBRACE,
                                  KEY_RIGHTBRACE, KEY_SEMICOLON, KEY_APOSTROPHE, KEY_GRAVE, KEY_BACKSLASH, KEY_COMMA, KEY_DOT, KEY_SLASH, KEY_SPACE};
  *shift = false;
  if (c >= 'a' && c <= 'z') return letters[c - 'a'];
  if (c >= 'A' && c <= 'Z') {
    *shift = true;
    return letters[c - 'A'];
  }
  switch (c) {
    case '\n': case '\r': return KEY_ENTER;
    case '\t': return KEY_TAB;
    case '\b': case 127: return KEY_BACKSPACE;
  }
  if (c < 32 || c > 126) return 0;
  const char *at = strchr(plain, (int)c);
  if (at) return keys[at - plain];
  at = strchr(shifted, (int)c);
  if (!at) return 0;
  *shift = true;
  return keys[at - shifted];
}

// The compositor compiles this with its own copy of xkeyboard-config and hands
// clients the result, so nothing here needs libxkbcommon.
const char us_keymap[] =
    "xkb_keymap {\n"
    "xkb_keycodes { include \"evdev+aliases(qwerty)\" };\n"
    "xkb_types { include \"complete\" };\n"
    "xkb_compatibility { include \"complete\" };\n"
    "xkb_symbols { include \"pc+us+inet(evdev)\" };\n"
    "};\n";

const uint16_t spare_keys[] = {
    KEY_Q, KEY_W, KEY_E, KEY_R, KEY_T, KEY_Y, KEY_U, KEY_I, KEY_O, KEY_P, KEY_A, KEY_S, KEY_D, KEY_F, KEY_G, KEY_H, KEY_J, KEY_K, KEY_L,
    KEY_Z, KEY_X, KEY_C, KEY_V, KEY_B, KEY_N, KEY_M, KEY_1, KEY_2, KEY_3, KEY_4, KEY_5, KEY_6, KEY_7, KEY_8, KEY_9, KEY_0,
    KEY_MINUS, KEY_EQUAL, KEY_LEFTBRACE, KEY_RIGHTBRACE, KEY_SEMICOLON, KEY_APOSTROPHE, KEY_GRAVE, KEY_BACKSLASH, KEY_COMMA, KEY_DOT, KEY_SLASH,
};
const size_t spare_key_count = sizeof spare_keys / sizeof *spare_keys;

char *keymap_for(const uint32_t *characters, size_t count) {
  size_t room = 512 + count * 64, used;
  char *map = must(malloc(room));
  used = (size_t)snprintf(map, room, "xkb_keymap {\nxkb_keycodes \"klein\" { minimum = 8; maximum = 255;\n");
  // xkb keycodes are evdev's plus eight.
  for (size_t i = 0; i < count; i++) used += (size_t)snprintf(map + used, room - used, "<K%u> = %u;\n", spare_keys[i], spare_keys[i] + 8);
  used += (size_t)snprintf(map + used, room - used,
                           "};\nxkb_types { include \"complete\" };\nxkb_compatibility { include \"complete\" };\nxkb_symbols \"klein\" {\n");
  for (size_t i = 0; i < count; i++) used += (size_t)snprintf(map + used, room - used, "key <K%u> {[ U%04X ]};\n", spare_keys[i], characters[i]);
  snprintf(map + used, room - used, "};\n};\n");
  return map;
}
