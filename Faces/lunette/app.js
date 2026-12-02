/*
 * Lunette - regence's Breguet bosom moon, taken out of its corner and
 * opened up to the whole upper half of the dial: the aperture's straight
 * edge is the horizontal diameter, its arc is the dial's own rim, and the
 * two moons ride a disc turning about the screen centre, so one of them
 * climbs out from behind the left lobe, crosses the sky and sets behind
 * the right one over a synodic month.  Below the horizon, the calendar
 * (weekday, date, month) and the moon's own reading: phase and age.
 *
 * The moon is a sprite swap, one frame per disc rotation - the aperture
 * is far too big to redraw as live geometry, and svg_image under a
 * punched window does not render on this firmware anyway.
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

	"dows": ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'],
	"mons": ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN',
		'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'],
	"phases": ['NEW MOON', 'WAXING CRESCENT', 'FIRST QUARTER',
		'WAXING GIBBOUS', 'FULL MOON', 'WANING GIBBOUS',
		'LAST QUARTER', 'WANING CRESCENT'],

	// one synodic month, and the number of sprites gen_assets.py renders
	// over it (LUN_FRAMES) - the disc turns 180 deg in that time, so the
	// two moons swap lobes and the aperture is back at new
	"synodic": 29.530588861,
	"frames": 24,

	// Sakamoto's method; m is 1..12, returns 0=Sunday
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
	// Meeus ch. 49 with only the three leading periodic terms - within
	// ~0.05 d of the full series, a twentieth of a frame here.
	"new_moon": function (k) {
		var t = k / 1236.85;
		var mp = 201.5643 + 385.81693528 * k;   // moon's mean anomaly
		return 2451550.09766 + this.synodic * k + 0.00015437 * t * t
			- 0.40720 * this.deg_sin(mp)
			+ 0.17241 * this.deg_sin(2.5534 + 29.10535670 * k)
			+ 0.01608 * this.deg_sin(2 * mp);
	},

	// the lunation we are in: days elapsed since its *true* new moon and
	// its own length, both from the new moons either side of now rather
	// than from a mean lunation counted off a fixed epoch.  The orbit is
	// elliptical, so a real new moon falls up to ~0.6 d either side of
	// the mean one - half a frame at 24 of them, and a whole day on the
	// age readout.  Time of day matters for the same reason: a frame is
	// 1.2 d wide, so a date alone cannot say which side of the new moon
	// we are on.  The length is measured, not assumed, because months
	// run 29.27 to 29.84 d: dividing by the mean 29.53 would put a long
	// month past frame 23 and past DAY 30 in its last hours.
	"lunation": function () {
		// the phase is a sky event, the same in every time zone, so this
		// is UTC - no time_zone_local offset
		var jd = get_unix_time() / 86400.0 + 2440587.5;
		var k = Math.floor((jd - 2451550.09766) / this.synodic);
		var nm = this.new_moon(k);
		if (nm > jd)                    // mean lunation k has not run yet
			nm = this.new_moon(--k);
		var next = this.new_moon(k + 1);
		if (next <= jd) {               // ... or it is already over
			k += 1;
			nm = next;
			next = this.new_moon(k + 1);
		}
		return { "age": jd - nm, "len": next - nm };
	},

	"compute": function () {
		var c = (typeof get_common === 'function') ? get_common() : common;
		var y = c.year || 2026;
		var mo = c.month || 0;
		var d = c.date || 1;
		var lun = this.lunation();
		var frac = lun.age / lun.len;
		// the eight named phases are 1/8 of a month wide and centred on
		// their event, so new/full/quarter each straddle their own day
		var name = this.phases[Math.floor(frac * 8 + 0.5) % 8];
		// round, not floor: each sprite draws the disc at its own phase,
		// so the nearest frame is the one that matches the sky
		var i = Math.round(frac * this.frames) % this.frames;
		return {
			"json_file": 'lunette_layout',
			"moon": 'moon' + (i < 10 ? '0' : '') + i,
			"dow": this.dows[this.day_of_week(y, mo + 1, d)],
			"date": '' + d,
			"mon": this.mons[mo],
			"phase": name,
			// the moon's age as a dial would count it: day 1 is new
			"age": 'DAY ' + (Math.floor(lun.age) + 1)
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

	// The phone can push {"<this app>._.config.start_app": name, ...seq}
	// to launch another app without a physical button (see glass/app.js).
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
			if (typeof disable_time_telling === 'function')
				disable_time_telling();
			this.telling = false;
			response.move = { "h": 360, "m": -360, "is_relative": true };
			start_timer(this.node_name, 'hands', 2200);
		} else if (event.is_button_event || this.is_button(event)) {
			// per-face shortcuts if configured, otherwise hand the event
			// back to the system so master._.config.buttons still works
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
