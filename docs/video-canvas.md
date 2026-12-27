# Selecting a screen-sharing canvas

Clients can choose the output canvas for the lifetime of a video session.
The existing automatic mode still uses the first frame when the option is omitted.

```json
{"type":"session.start","options":{"muteOnConnect":false,"video":true,"visualProfile":"detail"}}
```

Use `balanced` for 960 × 540 or `detail` for 1280 × 720. Both web clients also
accept the option in their interaction store's `connect` method. Core reports
the effective width and height in `session.state.visualPlan`. Use that geometry
for every JPEG, including screen share and camera-off frames. When the plan is
absent, use the legacy first-frame behavior. Older servers can ignore the new
option. Audio-only connections and the computer-control surface do not opt in.

The profile is local to the app. It changes neither camera capture constraints
nor provider-specific model settings. Encoding a larger canvas may increase
upload size without improving model accuracy. Changing the profile requires
starting a new session.
