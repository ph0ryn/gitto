//go:build !darwin

package workspace

import "time"

func fileChangeTime(string) (time.Time, bool) {
	return time.Time{}, false
}
