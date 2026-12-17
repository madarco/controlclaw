import "ai";

// Extend the MessagePart type from the ai package to add reasoning support
declare module "ai" {
  interface MessagePart {
    type: string;
    text?: string;
    reasoning?: string;
    toolInvocation?: any;
  }
}
