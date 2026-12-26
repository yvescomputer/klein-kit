-- Klein Computer agent desktop: a private nested Hyprland that runs on a
-- hidden special workspace of the user's compositor. Klein writes this file
-- per desktop and prepends the hl.monitor() line (the desktop's size).
--
-- Deliberately bare: no autostart or exec, no user config, no animations,
-- blur, gaps or splash, and no autoreload. XWayland stays off until it is
-- verified inside a nested instance.
hl.config({
  general = { gaps_in = 0, gaps_out = 0, border_size = 0, layout = "dwindle" },
  decoration = { rounding = 0, shadow = { enabled = false }, blur = { enabled = false } },
  animations = { enabled = false },
  misc = {
    disable_hyprland_logo = true,
    disable_splash_rendering = true,
    force_default_wallpaper = 0,
    background_color = 0x202020,
    -- Inside the agent desktop an app asking for focus should get it.
    focus_on_activate = true,
    disable_watchdog_warning = true,
    disable_hyprland_guiutils_check = true,
    disable_autoreload = true,
  },
  ecosystem = { no_update_news = true, no_donation_nag = true },
  input = { kb_layout = "us", follow_mouse = 1 },
  xwayland = { enabled = false },
  -- The nested output has no hardware planes; software cursors also show up
  -- in grim -c captures.
  cursor = { no_hardware_cursors = true },
})

-- While Klein types or presses keys (AgentDesktop.holdFocus), a window that
-- opens or asks for focus does not take it, so it cannot get keystrokes
-- meant for the window Klein checked.
local new_windows_wait = hl.window_rule({
  name = "klein-hold-focus",
  enabled = false,
  match = { class = ".*" },
  no_initial_focus = true,
})

function klein_hold_focus(held)
  new_windows_wait:set_enabled(held)
  hl.config({ misc = { focus_on_activate = not held } })
end
