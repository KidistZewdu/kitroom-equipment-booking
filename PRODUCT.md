# Kitroom product plan

## Who it serves

A student club, campus lab, or small team with shared equipment and a person who hands it out. Members need a confirmed time without messaging several people. Organizers need a record they can use at the desk when the next borrower arrives.

## Core workflow

1. **Find and reserve.** A member searches for an item, reviews its reservations, chooses a start and end time, and receives a confirmation. Availability displays times in the browser's local time zone.
2. **Resolve a conflict.** If another member takes that window first, Kitroom explains the conflict and proposes the next window of the requested duration. The member reviews and confirms any new time.
3. **Manage the loan.** A member can cancel their own reservation before pickup. Organizers record pickup during the reserved window and record return when the item comes back. An overdue checkout blocks another pickup until the item is returned.

## Pilot acceptance

- A first-time member can find an item and book it without help. Ask them to complete the task in under two minutes, then ask which screen caused hesitation.
- Two members attempting the same item and window receive one confirmation and one actionable conflict. Back-to-back reservations are allowed. A cancellation releases the time.
- The organizer can add an item, identify its current borrower, record pickup and return, and see whether it can be handed to the next borrower.
- A member can see their own bookings. A visitor sees availability with only start and end times. Organizer actions require organizer access.
- The catalog, booking controls, and organizer desk support a phone-width viewport. Check keyboard navigation and form error messages during the pilot.

## Pilot measures

Track time to first successful booking, booking attempts that end in a conflict, and completed reservations that have both a pickup and return. Use a simple observation sheet during the pilot. Prioritize fixes when users abandon a booking or an organizer cannot tell whether an item is physically out.

For teams that request reminders, a durable database outbox and a delivery worker are the next architecture decision. Add a message broker when multiple consumers need the same events or independent replay. The pilot's daily workflow is synchronous and uses the PostgreSQL booking transaction as the confirmation point.
