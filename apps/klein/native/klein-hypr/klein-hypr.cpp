// klein-hypr: Klein Computer's optional Hyprland plugin, for clicks, scrolls
// and keys in one of the user's own windows without the user's seat.
//
// Hyprland has one seat: one cursor, one keyboard focus. Moving either to
// reach a background window would take it from the user. This plugin instead
// talks to the target app's own wl_pointer and wl_keyboard objects: it sends
// that client enter, the events, and leave, and nothing else. The seat's
// focus, the cursor and every other client are untouched.
//
// It refuses a window whose client also owns what the user's pointer or
// keyboard is on: events for one of its surfaces would reach the app the user
// is in. Klein also never asks for the window the user is using.
//
// It is built on the user's machine against their Hyprland's own headers
// (pkg-config hyprland) and refuses to start on any other Hyprland build.
// Klein loads it only after it passed a self-test inside a throwaway nested
// Hyprland, and only when the user turned it on.
//
// hyprctl kleinhypr version
// hyprctl kleinhypr click  <address> <x> <y> <button> <count>     (surface-local logical px; button: 272 left, 273 right, 274 middle)
// hyprctl kleinhypr scroll <address> <x> <y> <dx> <dy>             (wheel steps)
// hyprctl kleinhypr keys   <address> <mods>:<keycode>[ <mods>:<keycode>...]   (evdev codes; mods: xkb mask, 1 shift 4 ctrl 8 alt 64 super)

#include <hyprland/src/plugins/PluginAPI.hpp>
#include <hyprland/src/version.h>
#include <hyprland/src/desktop/state/WindowState.hpp>
#include <hyprland/src/desktop/view/Window.hpp>
#include <hyprland/src/managers/SeatManager.hpp>
#include <hyprland/src/protocols/core/Seat.hpp>
#include <hyprland/src/protocols/core/Compositor.hpp>

#include <chrono>
#include <cstdint>
#include <format>
#include <sstream>
#include <string>
#include <vector>

static HANDLE                g_handle = nullptr;
static SP<SHyprCtlCommand>   g_command;
static constexpr const char* KLEIN_HYPR_PROTOCOL = "1";

APICALL EXPORT std::string PLUGIN_API_VERSION() {
    return HYPRLAND_API_VERSION;
}

static uint32_t nowMs() {
    return static_cast<uint32_t>(std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now().time_since_epoch()).count());
}

static PHLWINDOW windowAt(const std::string& address) {
    uintptr_t wanted = 0;
    try {
        wanted = std::stoull(address.starts_with("0x") ? address.substr(2) : address, nullptr, 16);
    } catch (...) { return nullptr; }
    for (const auto& w : Desktop::windowState()->windows()) {
        if (rc<uintptr_t>(w.get()) == wanted)
            return w;
    }
    return nullptr;
}

static wl_client* clientOf(const WP<CWLSurfaceResource>& surface) {
    const auto s = surface.lock();
    return s ? s->client() : nullptr;
}

// What makes a target unsafe: its client is the one the user's pointer or keyboard is on.
static std::string sharedWithUser(wl_client* client) {
    if (client == clientOf(g_pSeatManager->m_state.keyboardFocus))
        return "that app has the user's keyboard focus";
    if (client == clientOf(g_pSeatManager->m_state.pointerFocus))
        return "the user's pointer is over that app";
    return "";
}

struct STarget {
    PHLWINDOW               window;
    SP<CWLSurfaceResource>  surface;
    SP<CWLSeatResource>     seat;
    std::string             error;
};

static STarget target(const std::string& address) {
    STarget t;
    t.window = windowAt(address);
    if (!t.window || !t.window->m_isMapped)
        return {.error = "no such window"};
    if (t.window->m_isX11)
        return {.error = "XWayland windows are not supported"};
    t.surface = t.window->resource();
    if (!t.surface)
        return {.error = "the window has no surface"};
    if (const auto why = sharedWithUser(t.surface->client()); !why.empty())
        return {.error = "refused: " + why};
    t.seat = g_pSeatManager->seatResourceForClient(t.surface->client());
    if (!t.seat)
        return {.error = "the app has no seat"};
    return t;
}

static std::string click(const STarget& t, double x, double y, uint32_t button, int count) {
    // The surface under the point (a subsurface, say), and the point in it.
    auto [surface, local] = t.surface->at({x, y}, true);
    if (!surface) {
        surface = t.surface;
        local   = {x, y};
    }
    int sent = 0;
    for (const auto& weak : t.seat->m_pointers) {
        const auto p = weak.lock();
        if (!p || !p->good())
            continue;
        p->sendEnter(surface, local);
        p->sendFrame();
        p->sendMotion(nowMs(), local);
        p->sendFrame();
        for (int i = 0; i < count; ++i) {
            p->sendButton(nowMs(), button, WL_POINTER_BUTTON_STATE_PRESSED);
            p->sendFrame();
            p->sendButton(nowMs(), button, WL_POINTER_BUTTON_STATE_RELEASED);
            p->sendFrame();
        }
        p->sendLeave();
        p->sendFrame();
        ++sent;
    }
    return sent ? "ok" : "the app has no pointer";
}

static std::string scroll(const STarget& t, double x, double y, int dx, int dy) {
    auto [surface, local] = t.surface->at({x, y}, true);
    if (!surface) {
        surface = t.surface;
        local   = {x, y};
    }
    int sent = 0;
    for (const auto& weak : t.seat->m_pointers) {
        const auto p = weak.lock();
        if (!p || !p->good())
            continue;
        p->sendEnter(surface, local);
        p->sendFrame();
        p->sendMotion(nowMs(), local);
        p->sendFrame();
        p->sendAxisSource(WL_POINTER_AXIS_SOURCE_WHEEL);
        if (dy != 0) {
            p->sendAxisValue120(WL_POINTER_AXIS_VERTICAL_SCROLL, dy * 120);
            p->sendAxis(nowMs(), WL_POINTER_AXIS_VERTICAL_SCROLL, dy * 15.0);
        }
        if (dx != 0) {
            p->sendAxisValue120(WL_POINTER_AXIS_HORIZONTAL_SCROLL, dx * 120);
            p->sendAxis(nowMs(), WL_POINTER_AXIS_HORIZONTAL_SCROLL, dx * 15.0);
        }
        p->sendFrame();
        p->sendLeave();
        p->sendFrame();
        ++sent;
    }
    return sent ? "ok" : "the app has no pointer";
}

static std::string keys(const STarget& t, const std::vector<std::pair<uint32_t, uint32_t>>& chords) {
    int sent = 0;
    for (const auto& weak : t.seat->m_keyboards) {
        const auto k = weak.lock();
        if (!k || !k->good())
            continue;
        wl_array none;
        wl_array_init(&none);
        k->sendEnter(t.surface, &none);
        wl_array_release(&none);
        for (const auto& [mods, code] : chords) {
            k->sendMods(mods, 0, 0, 0);
            k->sendKey(nowMs(), code, WL_KEYBOARD_KEY_STATE_PRESSED);
            k->sendKey(nowMs(), code, WL_KEYBOARD_KEY_STATE_RELEASED);
        }
        k->sendMods(0, 0, 0, 0);
        k->sendLeave();
        ++sent;
    }
    return sent ? "ok" : "the app has no keyboard";
}

static std::string handle(eHyprCtlOutputFormat, std::string request) {
    std::istringstream in(request);
    std::string        name, verb, address;
    in >> name >> verb;
    if (verb == "version")
        return std::format("klein-hypr {} {}", KLEIN_HYPR_PROTOCOL, GIT_COMMIT_HASH);
    in >> address;
    const auto t = target(address);
    if (!t.error.empty())
        return "error: " + t.error;
    if (verb == "click") {
        double   x = -1, y = -1;
        uint32_t button = 272;
        int      count  = 1;
        in >> x >> y >> button >> count;
        if (in.fail() || x < 0 || y < 0 || count < 1 || count > 3 || button < 272 || button > 274)
            return "error: bad arguments";
        return click(t, x, y, button, count);
    }
    if (verb == "scroll") {
        double x = -1, y = -1;
        int    dx = 0, dy = 0;
        in >> x >> y >> dx >> dy;
        if (in.fail() || x < 0 || y < 0 || dx < -50 || dx > 50 || dy < -50 || dy > 50)
            return "error: bad arguments";
        return scroll(t, x, y, dx, dy);
    }
    if (verb == "keys") {
        std::vector<std::pair<uint32_t, uint32_t>> chords;
        std::string                                chord;
        while (in >> chord) {
            const auto colon = chord.find(':');
            if (colon == std::string::npos)
                return "error: bad arguments";
            try {
                const auto mods = static_cast<uint32_t>(std::stoul(chord.substr(0, colon)));
                const auto code = static_cast<uint32_t>(std::stoul(chord.substr(colon + 1)));
                if (code == 0 || code > 767 || (mods & ~0xFFu))
                    return "error: bad arguments";
                chords.emplace_back(mods, code);
            } catch (...) { return "error: bad arguments"; }
        }
        if (chords.empty() || chords.size() > 256)
            return "error: bad arguments";
        return keys(t, chords);
    }
    return "error: unknown command";
}

APICALL EXPORT PLUGIN_DESCRIPTION_INFO PLUGIN_INIT(HANDLE handle_) {
    g_handle = handle_;
    // Built against these headers only: on any other Hyprland build its internals may differ.
    if (HyprlandAPI::getHyprlandVersion(g_handle).hash != GIT_COMMIT_HASH)
        throw std::runtime_error("klein-hypr was built for another Hyprland; Klein rebuilds it for this one");
    g_command = HyprlandAPI::registerHyprCtlCommand(g_handle, SHyprCtlCommand{.name = "kleinhypr", .exact = false, .fn = handle});
    return {"klein-hypr", "Klein Computer: clicks and keys in one app's window, without the user's seat", "Yves Computer Company", KLEIN_HYPR_PROTOCOL};
}

APICALL EXPORT void PLUGIN_EXIT() {
    if (g_command)
        HyprlandAPI::unregisterHyprCtlCommand(g_handle, g_command);
    g_command.reset();
}
