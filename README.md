# expo-image: a size change restarts a running download (iOS)

On iOS, `expo-image` cancels and restarts a running download each time the image view changes size. If the size changes again before the download ends, the image stays blank and each change costs another request. No prop of `<Image>` has to change for this.

This is the resize trigger of [expo/expo#49346](https://github.com/expo/expo/issues/49346) on its own. The `<Image>` is memoized and fills its parent, and only the parent `<View>` changes height. A small local server sends the image slowly and counts the requests.

## Versions

`expo` 58.1.1, `expo-image` 58.0.19, `react-native` 0.88.1 (New Architecture). Tested with Xcode 27.2 on iOS 27.2 simulators (iPhone and iPad). The numbers below are from single runs. Not tested: a physical device, Android, `expo` `main`.

## Run

```bash
npm ci
npm run server      # image server on port 4567
npx expo run:ios    # in a second terminal
```

The app reaches the server at `127.0.0.1`, so it needs a simulator on the same machine. The server sends a 1.1 MB PNG in 6 chunks over 750 ms. `GET /stats` returns its counters.

## Scenarios

Tap a button. The box above the buttons shows the events of the `<Image>` and the counters of the server. Buttons 1 to 4 start with empty caches and a new URL.

| Button | Parent height | Expected | Observed |
| --- | --- | --- | --- |
| 1. Control | stays at 200 | 1 request | 1 request, `onLoad` after about 0.8 s |
| 2. 1px resize loop | 200 and 201 in turn, every 120 ms, 25 times | 1 request, image after about 0.8 s | 26 requests, 25 aborted, blank during the loop, `onLoad` after 4.1 s |
| 3. 1px resize loop, `allowDownscaling={false}` | as 2 | as 2 | same as 2 |
| 4. Keyboard-like shrink | 260 to 170 in 18 steps of 50 ms | 1 request | 19 requests, 18 aborted, `onLoad` after 2.0 s |
| 5a. Control: warm cache, shrink | 260 to 200 after the image loaded | no request | no request, no reload |
| 5b. Control: warm cache, grow | 280 to 380 after the image loaded | no request | no request, 6 to 10 reloads from the disk cache |

`onError` stays at 0 in every run, and no request carries a `Range` header: each restart downloads the image from the start.

"Image renders" in the box counts the renders of the memoized `<Image>`. It does not rise during the loops, so the restarts do not come from a props update. (It reads 2 when a run first flips `allowDownscaling`, as button 3 does after any other button.)
