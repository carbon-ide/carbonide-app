export {}

declare global {
  interface MessageEvent {
    data: unknown
    ports: MessagePort[]
  }

  namespace NodeJS {
    interface Process {
      parentPort?: {
        on(
          event: 'message',
          listener: (event: { data: unknown; ports: MessagePort[] }) => void
        ): void
        postMessage(message: unknown): void
      }
    }
  }
}
