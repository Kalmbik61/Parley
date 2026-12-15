export const CABINET_ORIGIN: string;
export interface CabinetResponse { status: number; headers: Record<string, string>; body: string }
export function cabinetResponse(url: string, method: string, cookie?: string): CabinetResponse | undefined;
export interface GuestDemoNetwork {
  webOrigin: string;
  caFile: string;
  spki: string;
  frontRelay(targetPort: number): Promise<{ relay: string; caFile: string }>;
  close(): Promise<void>;
}
export function createGuestDemoNetwork(options: { guestDist: string }): Promise<GuestDemoNetwork>;
