// Each activity is a child of the layout's "activities" stack. Adding one is an
// entry here plus a child there. Anything can badge an activity under its own
// key: shared("activity.badges") = { <activity>: { <source>: number | true | null } }.

export const STACK = "activities";

export const ACTIVITIES = [
  { id: "spaces", title: "Spaces", icon: "mods/activity-bar/spaces.svg", child: "spaces-activity" },
  { id: "dashboard", title: "Dashboard", icon: "mods/activity-bar/dashboard.svg", child: "dashboard-activity" },
];

// The rail's width in the layout: views next to it inset their top bar by
// LIGHTS_INSET on macOS so the traffic lights, wider than the rail, stay clear.
export const RAIL = 48;
export const LIGHTS_INSET = 76 - RAIL;
