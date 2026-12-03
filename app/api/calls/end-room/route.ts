import { RoomServiceClient } from 'livekit-server-sdk';
import { getAuthenticatedUser } from '@/lib/auth';
import {
  jsonError,
  jsonForbidden,
  jsonSuccess,
  jsonUnauthorized,
} from '@/lib/api-response';

export async function POST(req: Request) {
  try {
    const user = await getAuthenticatedUser(req);
    if (!user) {
      return jsonUnauthorized();
    }

    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const roomName = String(body.roomName || '').trim();
    if (!roomName) {
      return jsonError('Missing roomName.', 400);
    }

    if (!roomName.includes(user.id)) {
      return jsonForbidden('Not authorized to close this room.');
    }

    const livekitUrl = process.env.LIVEKIT_URL || '';
    const livekitApiKey = process.env.LIVEKIT_API_KEY || '';
    const livekitApiSecret = process.env.LIVEKIT_API_SECRET || '';

    if (livekitUrl && livekitApiKey && livekitApiSecret) {
      const httpUrl = livekitUrl
        .replace(/^wss:\/\//, 'https://')
        .replace(/^ws:\/\//, 'http://');
      const roomService = new RoomServiceClient(
        httpUrl,
        livekitApiKey,
        livekitApiSecret
      );
      await roomService.deleteRoom(roomName).catch(() => {});
    }

    return jsonSuccess({ closed: true });
  } catch {
    return jsonSuccess({ closed: true });
  }
}
