// Live collaborators for lib/event-deposit.ts: the event's registrations
// sheet, the subscriber sheet, Resend and the admin Telegram ping.

import { getSheets, getAllSubscriberRows } from "./sheets.js";
import { sendEventDepositEmail } from "./email.js";
import { notifyAdmin } from "./telegram.js";
import type { DepositDeps, EventConfig } from "./event-deposit.js";

async function tabId(cfg: EventConfig): Promise<number> {
  const res = await getSheets().spreadsheets.get({
    spreadsheetId: cfg.sheetId,
    fields: "sheets.properties(sheetId,title)",
  });
  const tab = res.data.sheets?.find((s) => s.properties?.title === cfg.tab);
  if (tab?.properties?.sheetId == null) {
    throw new Error(`Tab "${cfg.tab}" not found in registrations sheet ${cfg.sheetId}`);
  }
  return tab.properties.sheetId;
}

export const liveDepositDeps: DepositDeps = {
  async listSessionIds(cfg) {
    const res = await getSheets().spreadsheets.values.get({
      spreadsheetId: cfg.sheetId,
      range: `${cfg.tab}!J2:J`,
    });
    return (res.data.values ?? []).map((r) => String(r[0] ?? "").trim()).filter(Boolean);
  },

  // values.append finds the end of the table from the cell values, so the tab
  // must carry no pre-set validation on empty rows (that is what broke the
  // Subscribers tab). The Attended checkbox is added to each new row instead.
  async appendRow(cfg, row) {
    const sheets = getSheets();
    const res = await sheets.spreadsheets.values.append({
      spreadsheetId: cfg.sheetId,
      range: `${cfg.tab}!A:K`,
      valueInputOption: "RAW",
      insertDataOption: "INSERT_ROWS",
      requestBody: { values: [row] },
    });
    const match = res.data.updates?.updatedRange?.match(/![A-Z]+(\d+)/);
    if (!match) return;
    const rowIndex = Number(match[1]) - 1; // 0-based for the grid API
    // Best-effort: the row is already saved, and a throw here would make Stripe
    // redeliver into the duplicate guard. A missing checkbox is cosmetic.
    try {
      const sheetId = await tabId(cfg);
      await sheets.spreadsheets.batchUpdate({
      spreadsheetId: cfg.sheetId,
      requestBody: {
        requests: [
          {
            setDataValidation: {
              range: {
                sheetId,
                startRowIndex: rowIndex,
                endRowIndex: rowIndex + 1,
                startColumnIndex: 6, // G Attended
                endColumnIndex: 7,
              },
              rule: { condition: { type: "BOOLEAN" } },
            },
          },
        ],
      },
      });
    } catch (err) {
      console.error("Attended checkbox not added:", err);
    }
  },

  getSubscriberRows: () => getAllSubscriberRows(),
  sendConfirmation: (reg, cfg) => sendEventDepositEmail(reg, cfg),
  notify: (message) => notifyAdmin(message),
};
