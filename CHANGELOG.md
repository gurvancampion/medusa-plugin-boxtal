# Changelog

The format is that of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org). Before 1.0, a minor version may break something: it is said here.

## [0.1.0] - Unreleased

The first public version. Tried on Medusa 2.23.2, 2.25.2 and 2.25.5, and against Boxtal's test environment only.

### Added

- A fulfilment provider for Boxtal's API v3: home delivery and pickup points, with one carrier or several in one shipping option.
- Live checkout prices from Boxtal's API v1, with a flat fallback.
- A pickup-point search for the storefront, `POST /store/boxtal/pickup-points`: around the delivery address or another place, from the street, saying when the street is not known. The chosen point is checked with Boxtal.
- Label purchase, cancellation and download, on the order page and in the Admin API. A purchase is never sent twice.
- Boxtal's signed events, tracking, and a scheduled read-back of what they missed.
- Guards on Medusa's own routes that cancel, ship or deliver a fulfilment.
- A local stand-in for Boxtal's API, with the command `boxtal-stand-in`.

### Fixed

Since the code was tried against Boxtal's test environment:

- A purchase whose open connection broke with `EHOSTUNREACH` or `ENETUNREACH` was taken for one that was never sent, and could be bought again. It is now "to check with Boxtal". Only a failed name lookup or connection means that nothing was sent.
- The check of the pickup point before a label is bought no longer fails because visitors search a lot, or because their searches made Boxtal ask to wait.
- On Medusa 2.25.2, a buyer who chose one of the carriers of a home delivery option was charged the cheapest one's price. They are now charged the price of the carrier they chose.

### Known limits

- The label routes check no permission of Medusa's licensed roles module: every signed-in member of staff can buy, cancel and download labels ([labels](docs/labels.md#admin-api)).
- One visitor with many carts can use up the pickup-point search for the others ([storefront](docs/storefront.md#a-known-limit-of-the-search)).
