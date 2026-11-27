/** Where a picture's bytes come from: a file on disk or bytes already in memory. */
export type PictureSource = { readonly path: string; readonly key?: string } | { readonly bytes: Uint8Array; readonly key?: string }

/** The size a picture is drawn at, in pixels. */
export interface PictureBox {
  readonly width: number
  readonly height: number
}

/** A picture cell value: the picture, its size and text, and the link it keeps when it cannot be placed. */
export interface PictureValue {
  readonly picture: PictureSource | undefined | Promise<PictureSource | undefined>
  readonly box?: PictureBox
  /** Alternative text for the picture. */
  readonly alt?: string
  /** The link the cell keeps. */
  readonly link?: string
  /** The cell text shown with the link. Default: `link`. */
  readonly text?: string
}

/** Limits for placing pictures in a workbook. */
export interface PictureOptions {
  /** Default 10 000. */
  readonly maxCount?: number
  /** Default 300 MiB. */
  readonly maxBytes?: number
  /** Default: the OS temp directory. */
  readonly spoolDir?: string
  /** Default 'stop': later pictures keep their link. 'error' throws FCT_E136 with meta.limit. */
  readonly onLimit?: 'stop' | 'error'
}

/** What happened to the pictures of one workbook. */
export interface PictureResult {
  readonly requested: number
  readonly placed: number
  readonly failed: number
  readonly skipped: number
  readonly distinct: number
  readonly bytes: number
  readonly stoppedBy?: 'maxCount' | 'maxBytes' | 'spoolSpace'
}

/** Settings for a picture loader that fetches pictures by URL. */
export interface PictureLoaderOptions {
  /** Fetches one picture. */
  fetch(url: string, signal: AbortSignal): Promise<Response>
  /** Converts fetched bytes before they are used. */
  transform?(bytes: Uint8Array, signal: AbortSignal): Promise<Uint8Array>
  /** How many pictures are fetched at once. */
  readonly concurrency: number
  /** Default: `concurrency`. */
  readonly transformConcurrency?: number
  /** Default 40 MiB. */
  readonly maxSourceBytes?: number
  /** Default 20 000. */
  readonly timeoutMs?: number
  /** Default 30 minutes. */
  readonly timeBudgetMs?: number
  /** Default 0.3, checked after `failSample` photos. */
  readonly failRatio?: number
  /** Default 50. */
  readonly failSample?: number
  /** Default 1: one more try after a network error, a 429 or a 5xx. 0 turns retries off. */
  readonly retries?: number
  /** Default 500: the wait before a retry, in ms, times the attempt number. */
  readonly retryDelayMs?: number
  readonly spoolDir?: string
  readonly signal?: AbortSignal
}

/** A picture loader: call it with a URL to get the picture, and dispose it when done. */
export interface PictureLoader extends AsyncDisposable {
  (url: string): Promise<PictureSource | undefined>
  readonly stats: {
    readonly requested: number
    readonly loaded: number
    readonly failed: number
    readonly skipped: number
    readonly stoppedBy?: 'timeBudget' | 'failRatio'
  }
  /** Stops the loader and waits for its work to finish. */
  close(): Promise<void>
}
