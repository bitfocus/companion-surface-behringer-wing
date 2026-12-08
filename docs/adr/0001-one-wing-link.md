# One WING link carries everything to and from the console

All reads, writes and console changes go through one WING link. Only the link knows which transport is in use, keeps
the record of our own writes, and resends a write that was lost. Control ownership acts only on changes that are not
ours and never resends. Before this, the OSC client, the console and the take-back check each kept part of that record
and each resent writes on its own, and the soak bugs came from the gaps between them.

The OSC Subscription (`/*S`) is a transitional adapter behind the link. It will be deleted once native TCP events alone
pass a console check, because the Subscription is exclusive with the Behringer Wing module. Keeping the Subscription
"for robustness" is not a reason to keep it.
