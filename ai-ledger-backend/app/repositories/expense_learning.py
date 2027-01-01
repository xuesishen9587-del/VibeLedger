"""One current vote per corrected capture. Never query financial amounts or raw model output."""
from datetime import date

from app.repositories.spending import rows


# Fixed launch cohort plus all subsequent edits. A correction made today on an
# older purchase counts, and last year's corrections do not expire next month.
SINCE = date(2026, 11, 1)


def corrections(conn, household_id):
    return rows(conn, """
        WITH evidence AS (
            SELECT a.entity_id,
                bool_or(
                    (a.action = 'update' AND a.before_data ? 'account_id'
                        AND a.before_data->>'account_id' IS DISTINCT FROM a.after_data->>'account_id')
                    OR (a.action = 'create' AND (a.after_data->'capture_feedback'->'changed') ? 'account')
                ) AS changed_account,
                bool_or(
                    (a.action = 'update' AND a.before_data ? 'category_id'
                        AND a.before_data->>'category_id' IS DISTINCT FROM a.after_data->>'category_id')
                    OR (a.action = 'create' AND (a.after_data->'capture_feedback'->'changed') ? 'category')
                ) AS changed_category
            FROM audit_events a
            JOIN households h ON h.id = a.household_id
            WHERE a.household_id = %s AND a.entity_type = 'transaction'
              AND a.actor_type IN ('user','device') AND a.action IN ('create','update')
              AND a.created_at >= (%s::date::timestamp AT TIME ZONE h.timezone)
              AND (a.action = 'update' OR a.after_data->'capture_feedback' ? 'changed')
            GROUP BY a.entity_id
        )
        SELECT r.user_id AS uploader, r.image_sha256 AS image, t.original_currency,
               t.remarks, t.merchant, t.expense_content,
               CASE WHEN e.changed_account THEN acc.id END AS account_id,
               CASE WHEN e.changed_category AND NOT t.category_uncertain THEN cat.id END AS category_id,
               created.after_data->'capture_feedback'->>'payment' AS payment
        FROM evidence e
        JOIN transactions t ON t.household_id = %s AND t.id = e.entity_id
        JOIN ingestion_requests r ON r.household_id=t.household_id AND r.id=t.source_request_id
        LEFT JOIN accounts acc ON acc.household_id=t.household_id AND acc.id=t.account_id AND acc.status='active'
        LEFT JOIN categories cat ON cat.household_id=t.household_id AND cat.id=t.category_id
            AND cat.status='active' AND cat.category_type='expense' AND NOT cat.is_fallback
        LEFT JOIN audit_events created ON created.household_id=t.household_id AND created.entity_id=t.id
            AND created.entity_type='transaction' AND created.action='create'
            AND created.source_request_id=t.source_request_id
        WHERE t.source='shortcut' AND t.transaction_type='expense' AND t.status='committed'
          AND r.request_kind='expense' AND r.status='committed' AND r.image_sha256 IS NOT NULL
          AND ((e.changed_account AND acc.id IS NOT NULL)
               OR (e.changed_category AND cat.id IS NOT NULL AND NOT t.category_uncertain))
    """, (household_id, SINCE, household_id))
