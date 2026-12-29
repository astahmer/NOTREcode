# Fake device fixtures

Invented test pattern used only by the fake device service, made once on this Mac with Homebrew's ffmpeg:

```sh
/opt/homebrew/bin/ffmpeg -y -hide_banner -loglevel error -f lavfi -i "testsrc=size=300x650:rate=10:duration=1.5" -vf "drawbox=x='mod(t*120,260)':y=300:w=32:h=32:color=red:t=fill" -c:v libx264 -profile:v baseline -level 3.1 -pix_fmt yuv420p -b:v 180k -maxrate 180k -bufsize 360k -x264-params "aud=1:keyint=10:min-keyint=10:scenecut=0:repeat-headers=1" -f h264 live-test-pattern.h264
/opt/homebrew/bin/ffmpeg -y -hide_banner -loglevel error -i live-test-pattern.h264 -frames:v 1 -q:v 5 live-test-pattern.jpg
/opt/homebrew/bin/ffmpeg -y -hide_banner -loglevel error -i live-test-pattern.h264 -frames:v 1 screenshot.png
```

Sizes: 18749 bytes (H.264, 15 frames at 10 fps), 15163 bytes (JPEG fallback), 13898 bytes (PNG screenshot).
