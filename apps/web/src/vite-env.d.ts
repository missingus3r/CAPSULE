/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_RELAY_URL?: string;
  readonly VITE_PUBLIC_APP_URL?: string;
  /** `.capsule` name of a site directory to link to. Empty hides the link. */
  readonly VITE_CAPSULE_INDEX?: string;
  readonly VITE_APP_SHELL?: string;
  /** Who built this app bundle (set by the builder's script, e.g. "Friday"). Empty hides the line. */
  readonly VITE_BUILT_BY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
