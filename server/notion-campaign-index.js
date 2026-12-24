"use strict";

const PARENTS = [
  { id: "383ce5b8-09f9-808e-8aaa-e7021218ae00", section: "ongoing" },
  { id: "3c3ce5b8-09f9-8049-ab1a-e624ab4764db", section: "closed" }
];

async function readAllChildren(notionGet, blockId) {
  const rows = [];
  let cursor = "";
  let pages = 0;
  do {
    const query = new URLSearchParams({ page_size: "100" });
    if (cursor) query.set("start_cursor", cursor);
    const body = await notionGet(`/blocks/${blockId}/children?${query}`);
    rows.push(...(body.results || []));
    cursor = body.has_more ? body.next_cursor : "";
    pages++;
  } while (cursor && pages < 50);
  if (cursor) throw new Error("Notion page has more than 5,000 child blocks");
  return rows;
}

/* The parents are the authority for campaign membership and status. A page
   ID is the durable identity; a campaign title is editable display data. */
async function readCampaignIndex({ notionGet, resolveDataSourceId }) {
  const campaigns = [];
  for (const parent of PARENTS) {
    const blocks = await readAllChildren(notionGet, parent.id);
    const pages = blocks.filter(block => block.type === "child_page");
    for (const block of pages) {
      const pageId = block.id;
      const children = await readAllChildren(notionGet, pageId);
      const dbBlock = children.find(child => child.type === "child_database");
      let dataSourceId = "";
      let lookupError = "";
      if (dbBlock) {
        try { dataSourceId = await resolveDataSourceId(dbBlock.id); }
        catch (error) { lookupError = error.message || "Could not read campaign data source"; }
      }
      campaigns.push({
        pageId,
        title: String(block.child_page?.title || "").trim() || "Untitled campaign",
        parentPageId: parent.id,
        section: parent.section,
        dataSourceId,
        lookupError
      });
    }
  }
  const ids = campaigns.map(c => c.pageId);
  return { ok: true, complete: true, parents: PARENTS.map(x => x.id), campaigns,
    duplicatePageIds: ids.filter((id, i) => ids.indexOf(id) !== i) };
}

module.exports = { PARENTS, readCampaignIndex, readAllChildren };
