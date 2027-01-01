import TimelinePage from "./timeline/page";

// Render the timeline directly at `/` so visiting the root URL (or bookmarks)
// avoids a 307 redirect round-trip to `/timeline`.
export default TimelinePage;
