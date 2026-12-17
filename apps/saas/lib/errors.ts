export enum ErrorCode {
  PLAN_LIMIT_REACHED = "PLAN_LIMIT_REACHED",
}

export class AuthError extends Error {
  statusCode: number;

  constructor(message: string, statusCode: number = 401) {
    super(message);
    this.name = "AuthError";
    this.statusCode = statusCode;
  }
}
