/*
 * Guilloche - an engine-turned dial: fine concentric texture under a hairline chapter ring, the date set in a slim cartouche.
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

	"dows": ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'],
	"fulls": ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY',
		'FRIDAY', 'SATURDAY'],
	"months": ['JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE',
		'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER'],

	"day_of_week": function (y, m, d) {
		var t = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4];
		if (m < 3)
			y -= 1;
		return (y + Math.floor(y / 4) - Math.floor(y / 100)
			+ Math.floor(y / 400) + t[m - 1] + d) % 7;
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
		var dow = this.day_of_week(c.year||2026,(c.month||0)+1,c.date||1);
		return {
			"json_file": 'seigaiha_layout',
			"date": this.dows[dow] + ' ' + (c.date || 1),
			"steps": this.fmt_steps(c.step_count),
			"moon": 'phase' + this.moon_phase()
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
			response.action = { "type": 'go_visible', "class": 'home' };
		} else if (t === 'timer_expired') {
			if (is_this_timer_expired(event, this.node_name, 'hands')) {
				this.move_hands(response);
			}
			if (this.visible
				&& is_this_timer_expired(event, this.node_name, 'tick')) {
				this.minutes += 1;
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
			if (typeof disable_time_telling === 'function')
				disable_time_telling();
			this.telling = false;
			response.move = { "h": 360, "m": -360, "is_relative": true };
			start_timer(this.node_name, 'hands', 2200);
		} else if (event.is_button_event || this.is_button(event)) {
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
