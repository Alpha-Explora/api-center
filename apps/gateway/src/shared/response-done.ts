import type { Response } from "express";

export const CLIENT_CLOSED_REQUEST = 499;

export function onResponseDone(response: Response, done: (statusCode: number) => void): void {
  let reported = false;
  const report = () => {
    if (reported) return;
    reported = true;
    done(response.writableFinished ? response.statusCode : CLIENT_CLOSED_REQUEST);
  };
  response.once("finish", report);
  response.once("close", report);
}
