const screen = document.querySelector('#screen');
const notice = document.querySelector('#site-notice');
const equipmentNav = document.querySelector('#equipment-nav');
const bookingsNav = document.querySelector('#bookings-nav');
const accountAction = document.querySelector('#account-action');
const accountName = document.querySelector('#account-name');
const accountDialog = document.querySelector('#account-dialog');
const accountForm = document.querySelector('#account-form');
const accountError = document.querySelector('#account-error');
const accountSubmit = document.querySelector('#account-submit');
const equipmentDialog = document.querySelector('#equipment-dialog');
const equipmentForm = document.querySelector('#equipment-form');
const equipmentError = document.querySelector('#equipment-error');
const equipmentSubmit = document.querySelector('#equipment-submit');
const cancelDialog = document.querySelector('#cancel-dialog');
const cancelError = document.querySelector('#cancel-error');
const cancelSubmit = document.querySelector('#confirm-cancel');

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const arts = new Set(['camera', 'projector', 'microphone', 'light']);
const statuses = {
  reserved: 'Reserved',
  checked_out: 'Picked up',
  returned: 'Returned',
  cancelled: 'Cancelled',
};

let user = null;
let catalog = null;
let page = 'catalog';
let accountMode = 'login';
let accountBusy = false;
let equipmentBusy = false;
let cancelBusy = false;
let pendingCancel = null;
let updateReservation = null;
let filters = { query: '', category: '' };

class RequestError extends Error {
  constructor(message, status, code, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function api(path, body) {
  let response;
  try {
    response = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: body === undefined ? { Accept: 'application/json' } : {
        Accept: 'application/json', 'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new RequestError('The server could not be reached. Check your connection and try again.');
  }

  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    throw new RequestError(
      data?.error?.message ?? 'The request could not be completed. Please try again.',
      response.status, data?.error?.code, data?.error?.details,
    );
  }
  return data;
}

function element(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(text, action, style = 'outline') {
  const node = element('button', 'button button-' + style, text);
  node.type = 'button';
  if (action) node.addEventListener('click', action);
  return node;
}

function setMessage(node, message = '') {
  node.textContent = message;
  node.hidden = !message;
}

function setNotice(message = '', error = false) {
  notice.classList.toggle('notice-error', error);
  setMessage(notice, message);
}

function setPage(next, content, { focus = true, message = '' } = {}) {
  page = next;
  updateReservation = null;
  if (next === 'bookings') {
    bookingsNav.setAttribute('aria-current', 'page');
    equipmentNav.removeAttribute('aria-current');
  } else {
    equipmentNav.setAttribute('aria-current', 'page');
    bookingsNav.removeAttribute('aria-current');
  }
  setNotice(message);
  screen.replaceChildren(content);
  const heading = screen.querySelector('h1');
  if (focus && heading) {
    heading.setAttribute('tabindex', '-1');
    heading.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
}

function refreshAccount() {
  accountAction.textContent = user ? 'Sign out' : 'Sign in';
  accountName.textContent = user?.name ?? '';
  accountName.hidden = !user;
  bookingsNav.textContent = user?.role === 'organizer' ? 'Organizer desk' : 'My bookings';
  bookingsNav.hidden = !user;
  updateReservation?.();
}

function setAccountMode(mode) {
  accountMode = mode;
  const registering = mode === 'register';
  const label = registering ? 'Create account' : 'Sign in';
  document.querySelector('#account-title').textContent = label;
  accountSubmit.textContent = label;
  document.querySelector('#account-switch').textContent = registering ? 'Use an existing account' : 'Create a member account';
  document.querySelector('#account-name-field').hidden = !registering;
  document.querySelector('#name-input').required = registering;
  const password = document.querySelector('#password-input');
  password.autocomplete = registering ? 'new-password' : 'current-password';
  password.minLength = registering ? 12 : 0;
  password.value = '';
  document.querySelector('#password-hint').hidden = !registering;
  setMessage(accountError);
}

function openAccount() {
  accountForm.reset();
  setAccountMode('login');
  accountDialog.showModal();
}

function panelMessage(title, message, retry) {
  const panel = element('div', 'empty-state');
  panel.append(element('h2', '', title), element('p', 'muted', message));
  if (retry) panel.append(button('Try again', retry));
  return panel;
}

function labeled(label, input) {
  const field = element('label', 'field');
  field.append(label, input);
  return field;
}

function art(item) {
  const graphic = element('div', 'gear-art');
  graphic.dataset.art = arts.has(item.imageKey) ? item.imageKey : 'equipment';
  graphic.setAttribute('aria-hidden', 'true');
  graphic.append(element('span', 'gear-object'));
  return graphic;
}

function gearCard(item) {
  const card = element('article', 'gear-card');
  const content = element('div', 'gear-content');
  const open = button('View availability', () => showEquipment(item));
  open.setAttribute('aria-label', 'View availability for ' + item.name);
  content.append(element('p', 'gear-category', item.category), element('h3', '', item.name));
  if (item.description) content.append(element('p', 'gear-description', item.description));
  content.append(open);
  card.append(art(item), content);
  return card;
}

function showCatalog({ focus = true, message = '' } = {}) {
  const shell = element('div');
  const hero = element('section', 'hero');
  const heroContent = element('div');
  heroContent.append(
    element('h1', '', 'Reserve equipment'),
    element('p', '', 'Find equipment for your next project, check the schedule, and choose a time to borrow it.'),
  );
  hero.append(heroContent);
  const heading = element('div', 'section-head');
  heading.append(element('h2', '', 'Equipment catalog'));
  if (user?.role === 'organizer') heading.append(button('Add equipment', openEquipmentDialog, 'primary'));
  shell.append(hero, heading);
  setPage('catalog', shell, { focus, message });

  if (catalog === null) {
    const pending = element('p', 'muted', 'Loading equipment…');
    pending.setAttribute('role', 'status');
    shell.append(pending);
    api('/api/equipment').then(data => {
      catalog = data.equipment;
      if (shell.isConnected) showCatalog({ focus: false, message });
    }).catch(error => {
      if (shell.isConnected) pending.replaceWith(panelMessage('Unable to load equipment', error.message, () => showCatalog({ focus: false })));
    });
    return;
  }
  if (!catalog.length) {
    shell.append(panelMessage('No equipment yet', 'Equipment will appear here when an organizer adds it.'));
    return;
  }

  const tools = element('div', 'catalog-tools');
  const search = element('input');
  search.type = 'search';
  search.placeholder = 'Search equipment';
  search.value = filters.query;
  const category = element('select');
  const all = element('option', '', 'All categories');
  all.value = '';
  category.append(all);
  for (const value of [...new Set(catalog.map(item => item.category))].sort()) {
    const option = element('option', '', value);
    option.value = value;
    category.append(option);
  }
  category.value = filters.category;
  if (category.selectedIndex === -1) category.value = '';
  tools.append(labeled('Search', search), labeled('Category', category));

  const count = element('p', 'catalog-count muted');
  count.setAttribute('aria-live', 'polite');
  const items = element('div', 'gear-grid');
  const noMatch = panelMessage('No matching equipment', 'Try a different search or category.');
  shell.append(tools, count, items, noMatch);

  function filter() {
    filters = { query: search.value, category: category.value };
    const query = search.value.trim().toLowerCase();
    const matches = catalog.filter(item => (
      (!category.value || item.category === category.value)
      && [item.name, item.category, item.description].some(text => text.toLowerCase().includes(query))
    ));
    count.textContent = matches.length === 1 ? '1 item' : matches.length + ' items';
    items.hidden = matches.length === 0;
    noMatch.hidden = matches.length > 0;
    items.replaceChildren(...matches.map(gearCard));
  }

  search.addEventListener('input', filter);
  category.addEventListener('change', filter);
  filter();
}

function localInput(date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 16);
}

function readSlot(start, end) {
  const startAt = new Date(start.value);
  const endAt = new Date(end.value);
  if (!Number.isFinite(startAt.getTime()) || !Number.isFinite(endAt.getTime())) {
    throw new Error('Choose a start time and an end time.');
  }
  if (localInput(startAt) !== start.value || localInput(endAt) !== end.value) {
    throw new Error('One of those local times is unavailable because the clocks change. Choose a different time.');
  }
  if (startAt.getTime() <= Date.now()) throw new Error('Choose a start time in the future.');
  if (endAt <= startAt) throw new Error('The end time must be after the start time.');
  return { startAt: startAt.toISOString(), endAt: endAt.toISOString() };
}

function timeRange(slot) {
  return dateTime.formatRange(new Date(slot.startAt), new Date(slot.endAt));
}

function dateField(label, value) {
  const input = element('input');
  input.type = 'datetime-local';
  input.required = true;
  input.value = value;
  return { field: labeled(label, input), input };
}

function availabilityPanel(item) {
  const panel = element('section', 'panel availability-panel');
  const heading = element('div', 'availability-heading');
  const reload = button('Refresh availability', refresh, 'quiet');
  heading.append(element('h2', '', 'Upcoming reservations'), reload);
  panel.append(heading, element('p', 'muted', 'Booked times in the next seven days.'));
  const content = element('div');
  panel.append(content);
  async function refresh() {
    if (reload.disabled) return;
    reload.disabled = true;
    const pending = element('p', 'muted', 'Checking availability…');
    pending.setAttribute('role', 'status');
    content.replaceChildren(pending);
    try {
      const { bookings } = await api('/api/equipment/' + encodeURIComponent(item.id) + '/availability');
      if (!bookings.length) {
        content.replaceChildren(element('p', '', 'No upcoming reservations.'));
        return;
      }
      const list = element('ul', 'availability-list');
      for (const slot of bookings) list.append(element('li', '', timeRange(slot)));
      content.replaceChildren(list);
    } catch (error) {
      const message = element('p', 'notice notice-error', error.message);
      message.setAttribute('role', 'alert');
      content.replaceChildren(message);
    } finally {
      reload.disabled = false;
    }
  }
  refresh();
  return { panel, refresh };
}

function showEquipment(item, { focus = true } = {}) {
  const shell = element('div');
  const back = button('Back to equipment', () => showCatalog(), 'quiet');
  back.classList.add('back-button');
  const layout = element('div', 'equipment-layout');
  const summary = element('section', 'panel equipment-info');
  const details = element('div', 'equipment-detail');
  details.append(element('p', 'gear-category', item.category), element('h1', '', item.name));
  if (item.description) details.append(element('p', 'muted', item.description));
  summary.append(art(item), details);
  const right = element('div');
  const panel = element('section', 'panel booking-panel');
  const availability = availabilityPanel(item);
  let refreshReservation = null;
  if (user?.role === 'organizer') {
    panel.append(
      element('h2', '', 'Manage bookings'),
      element('p', 'muted', 'Use the organizer desk to record pickups and returns.'),
      button('Open organizer desk', () => showBookings(), 'primary'),
    );
  } else {
    panel.append(element('h2', '', 'Choose a time'), element('p', 'muted field-hint', 'All times are local to your device' + (timezone ? ' (' + timezone + ').' : '.')));
    const nextHalfHour = Math.ceil((Date.now() + 60000) / 1800000) * 1800000;
    const start = dateField('Start', localInput(new Date(nextHalfHour)));
    const end = dateField('End', localInput(new Date(nextHalfHour + 3600000)));
    const dates = element('div', 'form-dates');
    dates.append(start.field, end.field);
    const action = button(user ? 'Reserve equipment' : 'Sign in to reserve', null, 'primary');
    action.type = 'submit';
    const feedback = element('div', 'notice');
    feedback.setAttribute('role', 'alert');
    feedback.hidden = true;
    const form = element('form', 'form-grid');
    form.append(dates, feedback, action);
    panel.append(form);

    form.addEventListener('input', () => setMessage(feedback));
    form.addEventListener('submit', async event => {
      event.preventDefault();
      setMessage(feedback);
      if (!user) {
        openAccount();
        return;
      }
      let slot;
      try {
        slot = readSlot(start.input, end.input);
      } catch (error) {
        feedback.classList.add('notice-error');
        setMessage(feedback, error.message);
        return;
      }
      action.disabled = true;
      try {
        await api('/api/bookings', { equipmentId: item.id, ...slot });
        if (form.isConnected) showBookings({ message: 'Booking confirmed for ' + item.name + '.' });
      } catch (error) {
        if (error.status === 401) {
          user = null;
          refreshAccount();
        }
        feedback.classList.add('notice-error');
        setMessage(feedback, error.message);
        if (error.code === 'BOOKING_CONFLICT') {
          availability.refresh();
          const next = new Date(error.details?.nextAvailableAt);
          const nextEnd = new Date(error.details?.nextAvailableEndAt);
          if (Number.isFinite(next.getTime()) && Number.isFinite(nextEnd.getTime()) && nextEnd > next) {
            const nextMinute = Math.ceil(next.getTime() / 60000) * 60000;
            const rounded = new Date(nextMinute);
            const roundedEnd = new Date(nextMinute + (nextEnd.getTime() - next.getTime()));
            const selected = button('Use next available time', () => {
              start.input.value = localInput(rounded);
              end.input.value = localInput(roundedEnd);
              feedback.classList.remove('notice-error');
              setMessage(feedback, 'Next time selected. Review it and reserve to confirm.');
              action.focus();
            });
            feedback.append(element('p', '', 'Suggested booking time: ' + dateTime.formatRange(rounded, roundedEnd)), selected);
          }
        }
      } finally {
        action.disabled = false;
      }
    });
    refreshReservation = () => {
      if (user?.role === 'organizer') {
        showEquipment(item, { focus: false });
      } else {
        action.textContent = user ? 'Reserve equipment' : 'Sign in to reserve';
      }
    };
  }
  right.append(panel, availability.panel);
  layout.append(summary, right);
  shell.append(back, layout);
  setPage('equipment', shell, { focus });
  updateReservation = refreshReservation;
}

function openEquipmentDialog() {
  equipmentForm.reset();
  setMessage(equipmentError);
  equipmentDialog.showModal();
}

function openCancel(booking) {
  pendingCancel = booking;
  setMessage(cancelError);
  cancelDialog.showModal();
}

async function updateBooking(booking, action, control) {
  control.disabled = true;
  setNotice();
  try {
    await api('/api/bookings/' + encodeURIComponent(booking.id) + '/' + action, {});
    if (control.isConnected) {
      showBookings({ message: action === 'pickup' ? 'Pickup recorded.' : 'Return recorded.' });
    }
  } catch (error) {
    if (control.isConnected) setNotice(error.message, true);
  } finally {
    control.disabled = false;
  }
}

function bookingCard(booking, organizer) {
  const row = element('li', 'booking-card');
  const detail = element('div');
  const heading = element('div', 'booking-heading');
  const state = element('span', 'status status-' + booking.status, statuses[booking.status]);
  heading.append(element('h3', '', booking.equipmentName), state);
  detail.append(heading, element('p', 'booking-time', timeRange(booking)));
  if (organizer && booking.memberName) detail.append(element('p', 'booking-person muted', 'Reserved by ' + booking.memberName));
  row.append(detail);

  const actions = element('div', 'booking-actions');
  if (!organizer && booking.status === 'reserved') {
    actions.append(button('Cancel booking', () => openCancel(booking)));
  } else if (organizer && booking.status === 'reserved') {
    const now = Date.now();
    if (new Date(booking.startAt).getTime() > now) {
      actions.append(element('span', 'field-hint', 'Pickup opens ' + dateTime.format(new Date(booking.startAt)) + '.'));
    } else if (new Date(booking.endAt).getTime() <= now) {
      actions.append(element('span', 'field-hint', 'Pickup window ended.'));
    } else {
      const pickup = button('Mark picked up', () => updateBooking(booking, 'pickup', pickup), 'primary');
      actions.append(pickup);
    }
  } else if (organizer && booking.status === 'checked_out') {
    const returned = button('Mark returned', () => updateBooking(booking, 'return', returned), 'primary');
    actions.append(returned);
  }
  if (actions.childElementCount) row.append(actions);
  return row;
}

function showBookings({ focus = true, message = '', selected = '' } = {}) {
  if (!user) {
    openAccount();
    return;
  }
  const organizer = user.role === 'organizer';
  const shell = element('div');
  const heading = element('div', 'page-head');
  const title = element('div');
  title.append(
    element('h1', '', organizer ? 'Organizer desk' : 'My bookings'),
    element('p', 'muted', organizer ? 'Manage reservations, pickups, and returns.' : 'See your reservations and when to pick up equipment.'),
  );
  const controls = element('div', 'button-row');
  controls.append(button('Refresh bookings', () => showBookings({ focus: false, selected: shell.querySelector('select')?.value ?? '' })));
  if (organizer) controls.append(button('Add equipment', openEquipmentDialog, 'primary'));
  heading.append(title, controls);
  const content = element('div');
  const pending = element('p', 'muted', 'Loading bookings…');
  pending.setAttribute('role', 'status');
  content.append(pending);
  shell.append(heading, content);
  setPage('bookings', shell, { focus, message });

  api('/api/bookings').then(({ bookings }) => {
    if (!shell.isConnected) return;
    if (!bookings.length) {
      content.replaceChildren(panelMessage(
        organizer ? 'No reservations yet' : 'You have no bookings',
        organizer ? 'Reservations appear here after members book equipment.' : 'Check the catalog for equipment and available times.',
      ));
      if (!organizer) content.firstElementChild.append(button('Browse equipment', () => showCatalog()));
      return;
    }
    const tools = element('div', 'booking-tools');
    const select = element('select');
    const all = element('option', '', 'All statuses');
    all.value = '';
    select.append(all);
    for (const [status, label] of Object.entries(statuses)) {
      const option = element('option', '', label);
      option.value = status;
      select.append(option);
    }
    select.value = selected;
    if (select.selectedIndex === -1) select.value = '';
    const count = element('p', 'booking-count muted');
    count.setAttribute('aria-live', 'polite');
    tools.append(labeled('Status', select), count);
    const items = element('ul', 'booking-list');
    const empty = panelMessage('No matching bookings', 'Choose another status to see more bookings.');
    content.replaceChildren(tools, items, empty);
    function filter() {
      const matching = bookings.filter(booking => !select.value || booking.status === select.value);
      count.textContent = matching.length === 1 ? '1 booking' : matching.length + ' bookings';
      empty.hidden = matching.length > 0;
      items.hidden = matching.length === 0;
      items.replaceChildren(...matching.map(booking => bookingCard(booking, organizer)));
    }
    select.addEventListener('change', filter);
    filter();
  }).catch(error => {
    if (!shell.isConnected) return;
    if (error.status === 401) {
      user = null;
      refreshAccount();
      showCatalog({ message: 'Your session expired. Sign in to view bookings.' });
      return;
    }
    content.replaceChildren(panelMessage('Unable to load bookings', error.message, () => showBookings({ focus: false })));
  });
}

document.querySelector('#brand').addEventListener('click', event => {
  event.preventDefault();
  showCatalog();
});
equipmentNav.addEventListener('click', () => showCatalog());
bookingsNav.addEventListener('click', () => showBookings());
accountAction.addEventListener('click', async () => {
  if (!user) {
    openAccount();
    return;
  }
  accountAction.disabled = true;
  try {
    await api('/api/auth/logout', {});
    user = null;
    refreshAccount();
    showCatalog({ message: 'Signed out.' });
  } catch (error) {
    setNotice(error.message, true);
  } finally {
    accountAction.disabled = false;
  }
});

document.querySelector('#account-close').addEventListener('click', () => {
  if (!accountBusy) accountDialog.close();
});
document.querySelector('#account-switch').addEventListener('click', () => {
  if (accountBusy) return;
  setAccountMode(accountMode === 'login' ? 'register' : 'login');
  document.querySelector(accountMode === 'register' ? '#name-input' : '#email-input').focus();
});
accountDialog.addEventListener('cancel', event => {
  if (accountBusy) event.preventDefault();
});
accountForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (accountBusy) return;
  accountBusy = true;
  accountSubmit.disabled = true;
  setMessage(accountError);
  try {
    const { name, email, password } = Object.fromEntries(new FormData(accountForm));
    const registering = accountMode === 'register';
    const result = await api(registering ? '/api/auth/register' : '/api/auth/login', {
      ...(registering ? { name: name.trim() } : {}), email: email.trim(), password,
    });
    user = result.user;
    accountForm.reset();
    accountDialog.close();
    refreshAccount();
    if (user.role === 'organizer') showBookings({ message: 'Signed in as ' + user.name + '.' });
    else setNotice('Signed in as ' + user.name + '.');
  } catch (error) {
    setMessage(accountError, error.message);
  } finally {
    accountBusy = false;
    accountSubmit.disabled = false;
  }
});

document.querySelector('#equipment-close').addEventListener('click', () => {
  if (!equipmentBusy) equipmentDialog.close();
});
equipmentDialog.addEventListener('cancel', event => {
  if (equipmentBusy) event.preventDefault();
});
equipmentForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (equipmentBusy) return;
  equipmentBusy = true;
  equipmentSubmit.disabled = true;
  setMessage(equipmentError);
  try {
    const values = Object.fromEntries(new FormData(equipmentForm));
    const payload = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.trim()]));
    const { equipment } = await api('/api/equipment', payload);
    catalog = null;
    equipmentDialog.close();
    if (page === 'catalog') showCatalog({ message: equipment.name + ' added to the catalog.' });
    else setNotice(equipment.name + ' added to the catalog.');
  } catch (error) {
    setMessage(equipmentError, error.message);
  } finally {
    equipmentBusy = false;
    equipmentSubmit.disabled = false;
  }
});

document.querySelector('#keep-booking').addEventListener('click', () => {
  if (!cancelBusy) cancelDialog.close();
});
cancelDialog.addEventListener('cancel', event => {
  if (cancelBusy) event.preventDefault();
});
cancelSubmit.addEventListener('click', async () => {
  if (!pendingCancel || cancelBusy) return;
  cancelBusy = true;
  cancelSubmit.disabled = true;
  setMessage(cancelError);
  try {
    await api('/api/bookings/' + encodeURIComponent(pendingCancel.id) + '/cancel', {});
    cancelDialog.close();
    pendingCancel = null;
    showBookings({ message: 'Booking cancelled.' });
  } catch (error) {
    setMessage(cancelError, error.message);
  } finally {
    cancelBusy = false;
    cancelSubmit.disabled = false;
  }
});

showCatalog({ focus: false });
api('/api/session').then(data => {
  user = data.user;
  refreshAccount();
  if (user?.role === 'organizer' && page === 'catalog' && catalog !== null) showCatalog({ focus: false });
}).catch(error => {
  setNotice(error.message, true);
}).finally(() => {
  accountAction.disabled = false;
});
