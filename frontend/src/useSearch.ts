import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "./api";

import type { SearchResult } from "./searchResults";

export function useSearch({ revision, source }: { revision: string; source: string }) {
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState<string | null>(null);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (open) input.current?.focus();
  }, [open]);

  useEffect(() => {
    if (query === null) return;
    const controller = new AbortController();
    setResult(null);
    setError(null);
    void api<SearchResult>(
      `/api/search?source=${source}&revision=${encodeURIComponent(revision)}&query=${encodeURIComponent(query)}`,
      controller.signal,
    )
      .then((data) => {
        if (!controller.signal.aborted) setResult(data);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted)
          setError(reason instanceof Error ? reason.message : "Could not search the repository.");
      });
    return () => controller.abort();
  }, [query, source, revision, version]);

  const search = useCallback((value: string) => {
    setQuery(value);
    setVersion((current) => current + 1);
  }, []);
  const clearQuery = useCallback(() => setQuery(null), []);

  return {
    input,
    open,
    setOpen,
    query,
    result,
    error,
    search,
    clearQuery,
  };
}

export type Search = ReturnType<typeof useSearch>;
