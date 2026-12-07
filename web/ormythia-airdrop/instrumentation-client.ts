// Vercel BotID: attaches an invisible challenge to check-in requests (verified in the API route).
import { initBotId } from "botid/client/core";

initBotId({ protect: [{ path: "/api/airdrop/checkin", method: "POST" }] });
