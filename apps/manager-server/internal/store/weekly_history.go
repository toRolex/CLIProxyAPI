package store

import "context"

type WeeklyReading struct {
	TimestampMS int64   `json:"timestamp_ms"`
	Remaining   float64 `json:"remaining_percent"`
	ResetMS     int64   `json:"reset_ms,omitempty"`
}
type WeeklySeries struct {
	AuthIndex  string          `json:"auth_index"`
	SourceHash string          `json:"source_hash,omitempty"`
	Points     []WeeklyReading `json:"points"`
}

// Keep every change and an hourly heartbeat. A relay can change auth index when
// its URL changes, so expose its existing source hash alongside the index.
func (s *Store) WeeklyHistory(ctx context.Context, from, to int64) ([]WeeklySeries, error) {
	rows, err := s.db.QueryContext(ctx, `
    select w.id,p.auth_index,case when p.auth_file_snapshot='' then p.source_hash else '' end,
           q.observed_at_ms,coalesce(q.remaining_percent,100-q.used_percent),coalesce(q.cycle_end_ms,0)
    from account_quota_windows w
    join usage_monitoring_event_projection_v1 p on p.event_id=(
        select event_id from usage_monitoring_event_projection_v1
        where account_key=w.account_key and timestamp_ms<=? order by timestamp_ms desc,event_id desc limit 1)
    join account_quota_snapshots q on q.logical_window_id=w.id
    where w.provider='codex' and w.window_kind='weekly'
      and w.model_scope_key in ('codex_main','all','') and w.last_seen_at_ms>=?
      and q.observed_at_ms between ? and ? and coalesce(q.remaining_percent,100-q.used_percent) between 0 and 100
    order by w.id,q.observed_at_ms,q.id`, to, from, from, to)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []WeeklySeries{}
	var previousID int64
	for rows.Next() {
		var id int64
		var series WeeklySeries
		var point WeeklyReading
		if err := rows.Scan(&id, &series.AuthIndex, &series.SourceHash, &point.TimestampMS, &point.Remaining, &point.ResetMS); err != nil {
			return nil, err
		}
		if id != previousID || len(result) == 0 {
			result = append(result, series)
			previousID = id
		}
		group := &result[len(result)-1]
		if n := len(group.Points); n > 0 {
			last := group.Points[n-1]
			if last.TimestampMS == point.TimestampMS {
				continue
			}
			if last.Remaining == point.Remaining && last.TimestampMS/3600000 == point.TimestampMS/3600000 {
				continue
			}
		}
		group.Points = append(group.Points, point)
	}
	return result, rows.Err()
}
