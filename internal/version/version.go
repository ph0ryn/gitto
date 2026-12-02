// Package version reports the build version of gitto.
package version

import (
	"runtime/debug"
	"strings"
)

// Version is set at build time with:
//
//	-ldflags "-X github.com/ph0ryn/gitto/internal/version.Version=..."
var Version = "dev"

// Current returns the build version without a leading "v" prefix.
// When Version is left at "dev", it falls back to module build info
// (such as binaries built via `go install ...@vX.Y.Z`).
func Current() string {
	return resolve(Version, debug.ReadBuildInfo)
}

func resolve(injected string, readBuildInfo func() (*debug.BuildInfo, bool)) string {
	if v := normalize(injected); v != "" && v != "dev" {
		return v
	}
	if info, ok := readBuildInfo(); ok && info != nil {
		if v := normalize(info.Main.Version); v != "" && v != "(devel)" {
			return v
		}
	}
	return "dev"
}

func normalize(v string) string {
	return strings.TrimPrefix(strings.TrimSpace(v), "v")
}
