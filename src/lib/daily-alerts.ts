// The switch for the daily alert emails, in a file of its own because the pages read it too.
/** true: the workflow run after 06:00 UTC emails every confirmed alert. false: no daily email goes out, and the site says so. */
export const DAILY_ALERTS_ON: boolean = true;

/** Said wherever an alert can be set up while the switch is off. */
export const ALERTS_NOT_YET = "Daily emails have not started yet. A confirmed alert will be used when they start.";
