// island-blur: the macOS blur behind the island's pills (main/island.ts).
//
// A transparent Electron window can't blur what is behind it: CSS
// backdrop-filter only sees the page. This puts one NSVisualEffectView
// under the window's web contents, blurring the desktop, and masks it to
// the pills' shapes, which the page reports every frame they move.
//
// A Node-API module. The few Node-API functions it calls are declared here
// rather than taken from node_api.h: Node-API's ABI is stable, and it builds
// with nothing but the macOS SDK (native/build-native.mjs).

#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/runtime.h>

extern "C" {
typedef struct napi_env__* napi_env;
typedef struct napi_value__* napi_value;
typedef struct napi_callback_info__* napi_callback_info;
typedef napi_value (*napi_callback)(napi_env env, napi_callback_info info);

int napi_get_cb_info(napi_env env, napi_callback_info info, size_t* argc, napi_value* argv, napi_value* this_arg, void** data);
int napi_get_buffer_info(napi_env env, napi_value value, void** data, size_t* length);
int napi_get_typedarray_info(napi_env env, napi_value typedarray, int* type, size_t* length, void** data, napi_value* arraybuffer, size_t* byte_offset);
int napi_create_function(napi_env env, const char* name, size_t length, napi_callback cb, void* data, napi_value* result);
int napi_set_named_property(napi_env env, napi_value object, const char* name, napi_value value);
int napi_get_boolean(napi_env env, bool value, napi_value* result);
int napi_get_undefined(napi_env env, napi_value* result);
}

static const int kFloat64Array = 8;
static const void* kEffectKey = &kEffectKey;

/** The window behind a getNativeWindowHandle() buffer: an NSView pointer. */
static NSWindow* windowOf(napi_env env, napi_value handle) {
  void* data = nullptr;
  size_t length = 0;
  if (napi_get_buffer_info(env, handle, &data, &length) != 0 || length < sizeof(void*)) return nil;
  NSView* view = (__bridge NSView*)(*(void**)data);
  return [view isKindOfClass:[NSView class]] ? view.window : nil;
}

static napi_value boolean(napi_env env, bool value) {
  napi_value result;
  napi_get_boolean(env, value, &result);
  return result;
}

/** attach(handle): puts the masked blur under the window's contents. */
static napi_value Attach(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 1) return boolean(env, false);
  NSWindow* window = windowOf(env, argv[0]);
  NSView* content = window.contentView;
  if (content == nil) return boolean(env, false);
  if (objc_getAssociatedObject(window, kEffectKey) != nil) return boolean(env, true);
  NSVisualEffectView* effect = [[NSVisualEffectView alloc] initWithFrame:content.bounds];
  effect.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  effect.material = NSVisualEffectMaterialPopover;
  effect.blendingMode = NSVisualEffectBlendingModeBehindWindow;
  // The island never has focus; it should look the same regardless.
  effect.state = NSVisualEffectStateActive;
  effect.hidden = YES;
  [content addSubview:effect positioned:NSWindowBelow relativeTo:nil];
  objc_setAssociatedObject(window, kEffectKey, effect, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  return boolean(env, true);
}

/**
 * mask(handle, shapes): shapes is a Float64Array of x, y, width, height,
 * radius, alpha per pill, in the page's pixels from its top left.
 */
static napi_value Mask(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  if (argc < 2) return undefined;
  NSWindow* window = windowOf(env, argv[0]);
  NSVisualEffectView* effect = objc_getAssociatedObject(window, kEffectKey);
  if (effect == nil) return undefined;
  int type = -1;
  size_t length = 0;
  void* data = nullptr;
  if (napi_get_typedarray_info(env, argv[1], &type, &length, &data, nullptr, nullptr) != 0 || type != kFloat64Array) return undefined;
  const double* values = (const double*)data;
  size_t count = length / 6;
  NSMutableArray<NSValue*>* rects = [NSMutableArray arrayWithCapacity:count];
  NSMutableArray<NSNumber*>* radii = [NSMutableArray arrayWithCapacity:count];
  NSMutableArray<NSNumber*>* alphas = [NSMutableArray arrayWithCapacity:count];
  for (size_t i = 0; i < count; i++) {
    const double* shape = values + i * 6;
    if (shape[2] <= 0 || shape[3] <= 0 || shape[5] <= 0) continue;
    [rects addObject:[NSValue valueWithRect:NSMakeRect(shape[0], shape[1], shape[2], shape[3])]];
    [radii addObject:@(shape[4])];
    [alphas addObject:@(fmin(shape[5], 1.0))];
  }
  [CATransaction begin];
  [CATransaction setDisableActions:YES];
  if (rects.count == 0) {
    effect.hidden = YES;
    effect.maskImage = nil;
  } else {
    // Drawn flipped, so the page's top-left coordinates hold.
    effect.maskImage = [NSImage imageWithSize:effect.bounds.size
                                      flipped:YES
                               drawingHandler:^BOOL(NSRect) {
                                 for (NSUInteger i = 0; i < rects.count; i++) {
                                   CGFloat radius = radii[i].doubleValue;
                                   [[NSColor colorWithWhite:0 alpha:alphas[i].doubleValue] set];
                                   [[NSBezierPath bezierPathWithRoundedRect:rects[i].rectValue xRadius:radius yRadius:radius] fill];
                                 }
                                 return YES;
                               }];
    effect.hidden = NO;
  }
  [CATransaction commit];
  return undefined;
}

extern "C" __attribute__((visibility("default"))) int32_t node_api_module_get_api_version_v1(void) {
  return 8;
}

extern "C" __attribute__((visibility("default"))) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
  napi_value fn;
  napi_create_function(env, "attach", SIZE_MAX, Attach, nullptr, &fn);
  napi_set_named_property(env, exports, "attach", fn);
  napi_create_function(env, "mask", SIZE_MAX, Mask, nullptr, &fn);
  napi_set_named_property(env, exports, "mask", fn);
  return exports;
}
