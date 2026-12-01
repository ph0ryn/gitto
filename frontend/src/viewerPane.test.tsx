import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { FileViewer } from "./viewerPane";

afterEach(cleanup);

describe("FileViewer", () => {
  it("shows a placeholder instead of throwing when text content is missing", () => {
    render(<FileViewer file={{ path: "main.ts", kind: "text", content: null, size: 0 }} />);

    expect(screen.getByText("No preview")).toBeVisible();
    expect(screen.getByText("The text of this 0 B file is unavailable.")).toBeVisible();
    expect(document.querySelector(".code-view")).not.toBeInTheDocument();
  });

  it("keeps the empty-state wording for binary and oversized files", () => {
    const { rerender } = render(
      <FileViewer file={{ path: "image.png", kind: "binary", content: null, size: 2048 }} />,
    );
    expect(screen.getByText("Binary file")).toBeVisible();
    expect(screen.getByText("This 2 KiB binary file cannot be previewed.")).toBeVisible();

    rerender(
      <FileViewer file={{ path: "big.txt", kind: "tooLarge", content: null, size: 4194304 }} />,
    );
    expect(screen.getByText("File is too large")).toBeVisible();
    expect(screen.getByText("The file (4 MiB) exceeds the 2 MiB preview limit.")).toBeVisible();
  });
});
