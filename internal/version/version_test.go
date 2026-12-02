package version

import (
	"runtime/debug"
	"testing"
)

func TestResolve(t *testing.T) {
	noBuildInfo := func() (*debug.BuildInfo, bool) { return nil, false }
	moduleBuildInfo := func(ver string) func() (*debug.BuildInfo, bool) {
		return func() (*debug.BuildInfo, bool) {
			return &debug.BuildInfo{Main: debug.Module{Version: ver}}, true
		}
	}

	tests := []struct {
		name      string
		injected  string
		buildInfo func() (*debug.BuildInfo, bool)
		want      string
	}{
		{
			name:      "prefers ldflags version over build info",
			injected:  "0.2.1",
			buildInfo: moduleBuildInfo("v0.1.0"),
			want:      "0.2.1",
		},
		{
			name:      "strips leading v from ldflags version",
			injected:  "v1.2.3",
			buildInfo: noBuildInfo,
			want:      "1.2.3",
		},
		{
			name:      "falls back to module version when injected is dev",
			injected:  "dev",
			buildInfo: moduleBuildInfo("v0.3.0"),
			want:      "0.3.0",
		},
		{
			name:      "returns dev when module version is devel",
			injected:  "dev",
			buildInfo: moduleBuildInfo("(devel)"),
			want:      "dev",
		},
		{
			name:      "returns dev when build info is unavailable",
			injected:  "dev",
			buildInfo: noBuildInfo,
			want:      "dev",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := resolve(tt.injected, tt.buildInfo); got != tt.want {
				t.Errorf("resolve(%q) = %q, want %q", tt.injected, got, tt.want)
			}
		})
	}
}
