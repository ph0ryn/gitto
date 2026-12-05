package workspace

import (
	"os"
	"syscall"
	"time"
)

// kqueue reports both reads and chmod as file attribute events. A read can
// change atime, while permission changes also change ctime.
func fileChangeTime(path string) (time.Time, bool) {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return time.Time{}, false
	}
	changed := info.Sys().(*syscall.Stat_t).Ctimespec
	return time.Unix(changed.Sec, changed.Nsec), true
}
