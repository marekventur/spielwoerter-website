/**
 * SQL condition for a suggestion that is still in the pipeline: undecided, or
 * approved but not yet published to the wordlist repo. Approved suggestions
 * keep their status forever, so without the synced_at check an approval from
 * months ago would block every new suggestion for the word.
 */
export const IN_PIPELINE_SQL = `(status IN ('draft', 'pending_review', 'ai_approved', 'needs_moderator')
  OR (status = 'moderator_approved' AND synced_at IS NULL))`;

/**
 * Answer to a description/base change for a word that was removed from the
 * list. The sync applies such changes only to listed words, so on a removed
 * word the change would be approved, appear in the change log and do nothing.
 */
export const NOT_LISTED_ERROR =
  "Dieses Wort wurde aus der Liste entfernt. Beschreibung und Grundform lassen sich erst ändern, wenn es wieder aufgenommen ist: Bitte schlage es neu vor.";

/** Same, for PowerEdit batches, which cannot re-add a removed word themselves. */
export const NOT_LISTED_BATCH_ERROR =
  "Dieses Wort wurde aus der Liste entfernt. Beschreibung und Grundform lassen sich erst ändern, wenn es wieder aufgenommen ist. Es kann auf seiner Wortseite neu vorgeschlagen werden; bitte nimm die Änderung hier heraus.";
