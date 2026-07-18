function formatAiringTime(airingAt) {
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(airingAt * 1000));
}

function AiringSchedule({
  date,
  error,
  loading,
  onNextDay,
  onPreviousDay,
  onSelect,
  schedule,
}) {
  const dateLabel = new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "short",
    weekday: "long",
  }).format(date);

  return (
    <aside className="airing-schedule">
      <header>
        <p className="eyebrow">Airing schedule</p>
        <div className="schedule-date-navigation">
          <button
            type="button"
            aria-label="Previous day"
            disabled={loading}
            title="Previous day"
            onClick={onPreviousDay}
          >
            &larr;
          </button>
          <h2>{dateLabel}</h2>
          <button
            type="button"
            aria-label="Next day"
            disabled={loading}
            title="Next day"
            onClick={onNextDay}
          >
            &rarr;
          </button>
        </div>
      </header>

      {loading ? (
        <div className="schedule-status">
          <span className="spinner small-spinner" aria-hidden="true" />
          <span>Loading schedule...</span>
        </div>
      ) : error ? (
        <p className="schedule-error">{error}</p>
      ) : schedule.length === 0 ? (
        <p className="schedule-status">No scheduled episodes for this day.</p>
      ) : (
        <div className="schedule-list">
          {schedule.map((entry) => {
            const title =
              entry.anime.title.english || entry.anime.title.romaji;

            return (
              <button
                type="button"
                className="schedule-entry"
                key={entry.id}
                onClick={() => onSelect(entry.anime)}
              >
                <img src={entry.anime.coverImage.large} alt="" />
                <span className="schedule-entry-copy">
                  <time dateTime={new Date(entry.airingAt * 1000).toISOString()}>
                    {formatAiringTime(entry.airingAt)}
                  </time>
                  <strong>{title}</strong>
                  <span>Episode {entry.episode}</span>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </aside>
  );
}

export default AiringSchedule;
