// Package web embeds the frontend built by pnpm build.
package web

import (
	"embed"
	"io/fs"
)

//go:embed dist
var files embed.FS

// Assets is the production frontend rooted at the built index.html.
func Assets() (fs.FS, error) {
	return fs.Sub(files, "dist")
}
