export const ROUTABLE_SEGMENT = /^[A-Za-z0-9_.@+-]{1,320}$/;

export function isRoutableSegment(value: string): boolean {
  return ROUTABLE_SEGMENT.test(value) && !/^\.+$/.test(value);
}
