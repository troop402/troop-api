/**
 * Shared customizable tabular Excel report modal helpers (`window.TroopTabularExport`).
 * Consumed by both `/carpool` and `/coordinator`.
 */
(function () {
  const STORAGE_KEY = 'twh_tabular_export_settings';

  const STANDARD_COLUMNS = [
    'trip_leg',
    'adult_name',
    'adult_cell',
    'adult_vehicle',
    'adult_passenger_seats',
    'seat_number',
    'rider_name',
    'rider_patrol',
    'rider_parent_names',
    'rider_parent_phone',
    'rider_permission',
    'rider_medical_forms',
    'rider_booster',
  ];

  const COLUMNS = [
    // Trip & Event Details
    { id: 'trip_leg', label: 'Trip Leg', category: 'Trip & Event' },
    { id: 'seat_number', label: 'Seat #', category: 'Trip & Event' },
    { id: 'event_title', label: 'Event Title', category: 'Trip & Event' },
    { id: 'event_date', label: 'Event Date', category: 'Trip & Event' },
    { id: 'event_location', label: 'Event Location', category: 'Trip & Event' },

    // Adult / Driver Details
    { id: 'adult_name', label: 'Driver Name', category: 'Adult / Driver' },
    { id: 'adult_cell', label: 'Driver Cell', category: 'Adult / Driver' },
    { id: 'adult_email', label: 'Driver Email', category: 'Adult / Driver' },
    { id: 'adult_leader_role', label: 'Leader Role', category: 'Adult / Driver' },
    { id: 'adult_syt', label: 'SYT Status', category: 'Adult / Driver' },
    { id: 'adult_state_training', label: 'State Training (AB506)', category: 'Adult / Driver' },
    { id: 'adult_safety_compliant', label: 'Safety Compliant', category: 'Adult / Driver' },
    { id: 'adult_total_seats', label: 'Total Vehicle Seats', category: 'Adult / Driver' },
    { id: 'adult_passenger_seats', label: 'Passenger Capacity', category: 'Adult / Driver' },
    { id: 'adult_vehicle', label: 'Vehicle Info', category: 'Adult / Driver' },
    { id: 'adult_license_plate', label: 'License Plate', category: 'Adult / Driver' },
    { id: 'adult_driver_status', label: 'Driver Status', category: 'Adult / Driver' },
    { id: 'adult_trip_legs', label: 'Driver Registered Legs', category: 'Adult / Driver' },
    { id: 'adult_attending', label: 'Adult Attending?', category: 'Adult / Driver' },
    { id: 'adult_comment', label: 'Driver Comment', category: 'Adult / Driver' },
    { id: 'adult_custom_note', label: 'Coordinator Note', category: 'Adult / Driver' },

    // Rider / Passenger Details
    { id: 'rider_type', label: 'Rider Type', category: 'Rider / Passenger' },
    { id: 'rider_name', label: 'Rider Name', category: 'Rider / Passenger' },
    { id: 'rider_parent_names', label: 'Parent / Emergency Contact', category: 'Rider / Passenger' },
    { id: 'rider_parent_phone', label: 'Parent Contact Phone', category: 'Rider / Passenger' },
    { id: 'rider_patrol', label: 'Patrol', category: 'Rider / Passenger' },
    { id: 'rider_rank', label: 'Rank', category: 'Rider / Passenger' },
    { id: 'rider_age', label: 'Age', category: 'Rider / Passenger' },
    { id: 'rider_grade', label: 'Grade', category: 'Rider / Passenger' },
    { id: 'rider_trip_legs', label: 'Rider Trip Legs', category: 'Rider / Passenger' },
    { id: 'rider_permission', label: 'Permission Slip', category: 'Rider / Passenger' },
    { id: 'rider_medical_forms', label: 'Medical Forms Needed', category: 'Rider / Passenger' },
    { id: 'rider_medical_part_a', label: 'Medical Part A', category: 'Rider / Passenger' },
    { id: 'rider_medical_part_b', label: 'Medical Part B', category: 'Rider / Passenger' },
    { id: 'rider_medical_part_c', label: 'Medical Part C', category: 'Rider / Passenger' },
    { id: 'rider_bsa_registered', label: 'BSA Registered', category: 'Rider / Passenger' },
    { id: 'rider_bsa_id', label: 'BSA ID', category: 'Rider / Passenger' },
    { id: 'rider_swim_test', label: 'Swim Test', category: 'Rider / Passenger' },
    { id: 'rider_swim_date', label: 'Swim Date', category: 'Rider / Passenger' },
    { id: 'rider_booster', label: 'Booster Plan', category: 'Rider / Passenger' },
    { id: 'rider_attendance_comment', label: 'Rider Attendance Comment', category: 'Rider / Passenger' },
    { id: 'rider_allergies', label: 'Allergies', category: 'Rider / Passenger' },
    { id: 'rider_dietary', label: 'Dietary Restrictions', category: 'Rider / Passenger' },
  ];

  function escHtml(str) {
    if (window.TroopUtils && typeof window.TroopUtils.esc === 'function') {
      return window.TroopUtils.esc(str);
    }
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function getSavedSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) return JSON.parse(raw);
    } catch {}
    return {
      columns: STANDARD_COLUMNS,
      splitTripLegs: true,
      includeOpenSeats: true,
      includeUnassigned: true,
    };
  }

  function saveSettings(settings) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {}
  }

  function updateCountBadge() {
    const checkedBoxes = document.querySelectorAll('input[name="tabularCol"]:checked');
    const badge = document.getElementById('tabularColCount');
    if (badge) {
      badge.textContent = `${checkedBoxes.length} column${checkedBoxes.length === 1 ? '' : 's'} selected`;
    }
  }

  function renderChecklist(selectedColIds = []) {
    const container = document.getElementById('tabularColumnsContainer');
    if (!container) return;
    const selectedSet = new Set(selectedColIds);
    const categories = ['Trip & Event', 'Adult / Driver', 'Rider / Passenger'];
    let html = '';

    categories.forEach((cat) => {
      const catCols = COLUMNS.filter((c) => c.category === cat);
      html += `<div class="tabular-col-category"><span>${escHtml(cat)}</span></div>`;
      html += '<div class="tabular-col-grid">';
      catCols.forEach((col) => {
        const checked = selectedSet.has(col.id) ? 'checked' : '';
        html += `
          <label class="tabular-col-item">
            <input type="checkbox" name="tabularCol" value="${escHtml(col.id)}" ${checked} onchange="onTabularOptionChanged()">
            <span>${escHtml(col.label)}</span>
          </label>
        `;
      });
      html += '</div>';
    });

    container.innerHTML = html;
    updateCountBadge();
  }

  function onOptionChanged() {
    updateCountBadge();
    const checkedCols = Array.from(document.querySelectorAll('input[name="tabularCol"]:checked')).map((el) => el.value);
    saveSettings({
      columns: checkedCols,
      splitTripLegs: Boolean(document.getElementById('tabOptSplitTripLegs')?.checked),
      includeOpenSeats: Boolean(document.getElementById('tabOptIncludeOpenSeats')?.checked),
      includeUnassigned: Boolean(document.getElementById('tabOptIncludeUnassigned')?.checked),
    });
  }

  function openModal(onOpen) {
    const settings = getSavedSettings();
    const splitEl = document.getElementById('tabOptSplitTripLegs');
    const openEl = document.getElementById('tabOptIncludeOpenSeats');
    const unEl = document.getElementById('tabOptIncludeUnassigned');
    if (splitEl) splitEl.checked = settings.splitTripLegs !== false;
    if (openEl) openEl.checked = settings.includeOpenSeats !== false;
    if (unEl) unEl.checked = settings.includeUnassigned !== false;

    renderChecklist(settings.columns || STANDARD_COLUMNS);
    if (typeof onOpen === 'function') {
      onOpen();
    } else {
      const modal = document.getElementById('tabularExportModal');
      if (modal) modal.style.display = 'flex';
    }
  }

  function resetToStandard() {
    const splitEl = document.getElementById('tabOptSplitTripLegs');
    const openEl = document.getElementById('tabOptIncludeOpenSeats');
    const unEl = document.getElementById('tabOptIncludeUnassigned');
    if (splitEl) splitEl.checked = true;
    if (openEl) openEl.checked = true;
    if (unEl) unEl.checked = true;
    renderChecklist(STANDARD_COLUMNS);
    saveSettings({
      columns: STANDARD_COLUMNS,
      splitTripLegs: true,
      includeOpenSeats: true,
      includeUnassigned: true,
    });
  }

  function selectAll(select) {
    document.querySelectorAll('input[name="tabularCol"]').forEach((cb) => {
      cb.checked = Boolean(select);
    });
    onOptionChanged();
  }

  async function download({
    eventId,
    title = 'event',
    customState = null,
    fetchFn = null,
    onCloseModal = null,
  } = {}) {
    const btn = document.getElementById('btnExecuteTabularExport');
    const origText = btn ? btn.textContent : '';
    try {
      if (btn) {
        btn.textContent = '⏳ Generating...';
        btn.disabled = true;
      }

      const checkedCols = Array.from(document.querySelectorAll('input[name="tabularCol"]:checked')).map((el) => el.value);
      if (checkedCols.length === 0) {
        alert('Please select at least one column to export.');
        return;
      }

      const splitTripLegs = Boolean(document.getElementById('tabOptSplitTripLegs')?.checked);
      const includeOpenSeats = Boolean(document.getElementById('tabOptIncludeOpenSeats')?.checked);
      const includeUnassigned = Boolean(document.getElementById('tabOptIncludeUnassigned')?.checked);

      saveSettings({
        columns: checkedCols,
        splitTripLegs,
        includeOpenSeats,
        includeUnassigned,
      });

      const payload = {
        columns: checkedCols,
        splitTripLegs,
        includeOpenSeats,
        includeUnassigned,
      };
      if (customState) {
        payload.customState = customState;
      }

      if (window.TroopToast?.showDownloadToast) {
        window.TroopToast.showDownloadToast('Preparing custom report (.xlsx)...', '⏳', false);
      }

      const doFetch = typeof fetchFn === 'function' ? fetchFn : window.fetch.bind(window);
      const res = await doFetch(`/api/events/${encodeURIComponent(eventId)}/tabular.xlsx`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!res.ok) throw new Error('Failed to generate tabular spreadsheet');

      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const safeTitle = String(title || 'event').replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
      a.download = `carpool_tabular_${eventId}_${safeTitle}.xlsx`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
      window.TroopAuth?.trackEvent?.('carpool_export', { format: 'tabular_xlsx' });

      if (typeof onCloseModal === 'function') {
        onCloseModal();
      } else {
        const modal = document.getElementById('tabularExportModal');
        if (modal) modal.style.display = 'none';
      }
      if (window.TroopToast?.showDownloadToast) {
        window.TroopToast.showDownloadToast('Downloaded! Saved to your Downloads folder.', '📥', true);
      }
    } catch (err) {
      if (window.TroopToast?.dismissDownloadToast) {
        window.TroopToast.dismissDownloadToast();
      }
      if (!err?.isAuthChallenge) {
        alert('Error downloading tabular spreadsheet: ' + (err?.message || err));
      }
    } finally {
      if (btn) {
        btn.textContent = origText;
        btn.disabled = false;
      }
    }
  }

  window.TroopTabularExport = {
    STORAGE_KEY,
    STANDARD_COLUMNS,
    COLUMNS,
    getSavedSettings,
    saveSettings,
    openModal,
    renderChecklist,
    updateCountBadge,
    onOptionChanged,
    resetToStandard,
    selectAll,
    download,
  };
})();
