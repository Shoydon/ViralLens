declare module 'pdfjs-dist/legacy/build/pdf.mjs' {
  export interface TextItem {
    str: string;
    dir: string;
    width: number;
    height: number;
    transform: number[];
    fontName: string;
    hasEOL: boolean;
  }
  export interface TextContent {
    items: (TextItem | { type: string })[];
  }
  export interface PdfPage {
    getTextContent(options?: Record<string, unknown>): Promise<TextContent>;
    getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[] }>;
    getViewport(options: { scale: number }): { width: number; height: number };
    cleanup(): void;
  }
  export interface PdfDocument {
    numPages: number;
    getPage(pageNumber: number): Promise<PdfPage>;
    getMetadata(): Promise<{ info?: Record<string, unknown> }>;
    destroy(): Promise<void>;
  }
  export function getDocument(options: Record<string, unknown>): { promise: Promise<PdfDocument> };
  export const GlobalWorkerOptions: { workerSrc: string };
}
