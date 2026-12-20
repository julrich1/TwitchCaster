set GOOS=linux
set GOARCH=arm64
go build
set GOOS=
set GOARCH=
scp -r twitch-caster configuration.json static pi@raspberrypi:
del twitch-caster