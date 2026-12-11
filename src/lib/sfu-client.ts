import type { Http } from "./http";
import type { MediaTicket } from "./types";

type Description = { sdp: string };

/**
 * The media server's HTTP signalling. Paths are relative on purpose: `ticket.sfu_url` is how a phone
 * reaches the server, and this page may only talk to the address it came from.
 */
export function createSfu(http: Http) {
  return {
    async publish(ticket: MediaTicket, offerSdp: string): Promise<string> {
      const query = new URLSearchParams({ room: ticket.room, user: ticket.publish_as });
      const { data } = await http("POST", `/simulcast?${query}`, {
        token: ticket.token,
        body: { type: "offer", sdp: offerSdp },
      });
      return (data as Description).sdp;
    },

    /** Who is sending video in this room right now. */
    async publishers(ticket: MediaTicket): Promise<string[]> {
      const query = new URLSearchParams({ room: ticket.room });
      const { data } = await http("GET", `/simulcast-room?${query}`, { token: ticket.token });
      return (data as { publishers: string[] }).publishers;
    },

    async subscribe(ticket: MediaTicket, from: string, offerSdp: string) {
      const query = new URLSearchParams({ room: ticket.room, from });
      const { data, headers } = await http("POST", `/simulcast-sub?${query}`, {
        token: ticket.token,
        body: { type: "offer", sdp: offerSdp },
      });
      return { id: headers.get("x-sub-id") ?? "", answerSdp: (data as Description).sdp };
    },

    /** Lets the server pick the video layer from its bandwidth estimate. */
    async selectAutomatic(ticket: MediaTicket, subscriptionId: string): Promise<void> {
      const query = new URLSearchParams({ id: subscriptionId, layer: "auto", policy: "bwe" });
      await http("POST", `/simulcast-select?${query}`, { token: ticket.token });
    },
  };
}

export type Sfu = ReturnType<typeof createSfu>;
