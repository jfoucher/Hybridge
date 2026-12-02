/*
 * Reserve — dress complication dial: Roman numerals, a moonphase
 * sub-dial under 12 (computed from the date, no phone needed), a
 * power-reserve fan along the bottom rim showing battery, and a date
 * window above 6.
 */
return {
	"node_name": '',
	"manifest": { "timers": ['tick', 'hands'] },
	"persist": {},
	"config": {},

	"visible": false,
	"handled_start_app_seq": null,
	"minutes": 0,

	"init": function () {},

	"is_button": function (event) {
		var t = event.type || '';
		return t.indexOf('top_') === 0
			|| t.indexOf('middle_') === 0
			|| t.indexOf('bottom_') === 0;
	},

	"fmt_steps": function (n) {
		n = n || 0;
		if (n >= 10000)
			return (Math.floor(n / 100) / 10) + 'k';
		return '' + n;
	},

	"deg_sin": function (x) {
		return Math.sin(x * (Math.PI / 180.0));
	},

	// Julian day of new moon number k (k = 0 is the one of 2000-01-06),
	// Meeus ch. 49 with only the three leading periodic terms — within
	// ~0.05 d of the full series, a hundredth of a phase here.
	"new_moon": function (k) {
		var t = k / 1236.85;
		var mp = 201.5643 + 385.81693528 * k;   // moon's mean anomaly
		return 2451550.09766 + 29.530588861 * k + 0.00015437 * t * t
			- 0.40720 * this.deg_sin(mp)
			+ 0.17241 * this.deg_sin(2.5534 + 29.10535670 * k)
			+ 0.01608 * this.deg_sin(2 * mp);
	},

	// where we are in the current lunation: 0 at new, 1 at the next new.
	// Both ends are *true* new moons, not a mean lunation counted off a
	// fixed epoch — the orbit is elliptical, so a real new moon falls up
	// to ~0.6 d either side of the mean one, and a phase here is only
	// 3.7 d wide.  Time of day matters for the same reason, so this
	// reads the clock rather than the date.  Dividing by the month's own
	// length rather than the mean 29.53 d keeps the fraction under 1:
	// months run 29.27 to 29.84 d, and a long one would otherwise run
	// off the end of the sprite list half a day before it ended.
	"moon_frac": function () {
		// the phase is a sky event, the same in every time zone, so this
		// is UTC — no time_zone_local offset
		var jd = get_unix_time() / 86400.0 + 2440587.5;
		var k = Math.floor((jd - 2451550.09766) / 29.530588861);
		var nm = this.new_moon(k);
		if (nm > jd)                    // mean lunation k has not run yet
			nm = this.new_moon(--k);
		var next = this.new_moon(k + 1);
		if (next <= jd) {               // ... or it is already over
			k += 1;
			nm = next;
			next = this.new_moon(k + 1);
		}
		return (jd - nm) / (next - nm);
	},

	// phase index 0..7; round, not floor, so each sprite is centred on
	// its phase and new/full show on the day the event happens
	"moon_phase": function () {
		return Math.round(this.moon_frac() * 8) % 8;
	},

	"compute": function () {
		var c = (typeof get_common === 'function') ? get_common() : common;
		var soc = c.battery_soc || 0;
		return {
			"json_file": 'reserve_layout',
			"moon": 'phase' + this.moon_phase(),
			"barc": 120 + Math.max(2, Math.round(soc * 1.2)),
			"date": '' + (c.date || 1)
		};
	},

	"draw": function (response, full) {
		response.draw = { "update_type": full ? 'du4' : 'gu4' };
		response.draw[this.node_name] = {
			"layout_function": 'layout_parser_json',
			"layout_info": this.compute()
		};
	},

	"move_hands": function (response) {
		if (typeof enable_time_telling !== 'function')
			return;
		var pos = enable_time_telling();
		this.telling = true;
		if (pos)
			response.move = {
				"h": pos.hour_pos,
				"m": pos.minute_pos,
				"is_relative": false
			};
	},

	// The phone can push {"<this app>._.config.start_app": name,
	// "<this app>._.config.start_app_seq": n} to launch another app
	// (e.g. workoutApp) without a physical button, using the same
	// open_app action the button_assignments path below already uses.
	// start_app_seq is a value the phone bumps on every push: without
	// it, this.config still reads the last-launched name on every
	// later common_update (a battery tick, a step-count change, ...)
	// and would re-open that app on each one. Only a *new* seq is a
	// fresh request; gated on visible since launching another app only
	// makes sense from the face that is actually on screen.
	"check_start_app": function (response) {
		if (!this.visible)
			return;
		var cfg = this.config || {};
		var target = cfg.start_app;
		var seq = cfg.start_app_seq;
		if (is_empty_string(target) || seq === this.handled_start_app_seq)
			return;
		this.handled_start_app_seq = seq;
		response.action = { "type": 'open_app', "node_name": target, "class": 'watch_app' };
	},

	"handler": function (event, response) {
		var t = event.type;
		if (t === 'system_state_update' && event.de) {
			if (event.le === 'visible') {
				this.visible = true;
				this.minutes = 0;
				this.move_hands(response);
				this.draw(response, true);
				start_timer(this.node_name, 'tick', 60000);
			} else {
				this.visible = false;
				stop_timer(this.node_name, 'tick');
			}
		} else if (t === 'ui_boot_up_done') {
			// reclaim the watchface slot after a reboot
			response.action = { "type": 'go_visible', "class": 'home' };
		} else if (t === 'timer_expired') {
			if (is_this_timer_expired(event, this.node_name, 'hands')) {
				// wrist flick over: put the hands back on time
				this.move_hands(response);
			}
			if (this.visible
				&& is_this_timer_expired(event, this.node_name, 'tick')) {
				this.minutes += 1;
				// full refresh every 15 min keeps ghosting down
				this.draw(response, (this.minutes % 15) === 0);
				start_timer(this.node_name, 'tick', 60000);
			}
		} else if (t === 'time_telling_update') {
			if (this.telling !== false)
				this.move_hands(response);
			if (this.visible)
				this.draw(response, false);
		} else if (t === 'common_update' || t === 'display_data_updated' || t === 'node_config_update') {
			this.check_start_app(response);
			if (this.visible)
				this.draw(response, false);
		} else if (t === 'flick_away') {
			// wrist flick: swing the hands out of the way with a full
			// relative turn, then the 'hands' timer puts them back
			// (same mechanic as the GB open-source watchface)
			if (typeof disable_time_telling === 'function')
				disable_time_telling();
			this.telling = false;
			response.move = { "h": 360, "m": -360, "is_relative": true };
			start_timer(this.node_name, 'hands', 2200);
		} else if (event.is_button_event || this.is_button(event)) {
			// per-face shortcuts if configured (GB button_assignments),
			// otherwise hand the event back to the system so the
			// master._.config.buttons shortcuts keep working
			var a = this.config && this.config.button_assignments;
			var handled = false;
			for (var i in a) {
				if (a[i] && a[i].button_evt === t) {
					response.action = {
						"type": 'open_app',
						"node_name": a[i].name,
						"class": 'watch_app'
					};
					handled = true;
				}
			}
			if (!handled && typeof forward_input === 'function')
				forward_input(event, [], {});
		}
	}
};
