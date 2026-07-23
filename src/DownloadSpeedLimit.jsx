import { formatSpeedLimit } from "./downloads.js";

const BYTES_PER_MEGABYTE = 1024 * 1024;

function DownloadSpeedLimit({ bytesPerSecond, error, onChange }) {
  const inputValue =
    bytesPerSecond < 0 ? "" : bytesPerSecond / BYTES_PER_MEGABYTE;

  function handleChange(event) {
    const value = event.target.value;

    if (value === "") {
      onChange(-1);
      return;
    }

    const megabytesPerSecond = Number(value);

    if (Number.isFinite(megabytesPerSecond) && megabytesPerSecond > 0) {
      onChange(Math.round(megabytesPerSecond * BYTES_PER_MEGABYTE));
    }
  }

  return (
    <label className="download-speed-limit">
      <span>Max download speed</span>
      <span className="download-speed-input">
        <input
          type="number"
          min="0.1"
          step="0.5"
          placeholder="Unlimited"
          value={inputValue}
          onChange={handleChange}
        />
        <b>MB/s</b>
      </span>
      <small>{error || formatSpeedLimit(bytesPerSecond)}</small>
    </label>
  );
}

export default DownloadSpeedLimit;
