import { json } from '@sveltejs/kit';
import { createClient, type PostgrestError } from '@supabase/supabase-js';
import type { RequestHandler } from './$types';
import { PUBLIC_SUPABASE_URL, PUBLIC_SUPABASE_ANON_KEY } from '$env/static/public';

const supabase = createClient(PUBLIC_SUPABASE_URL, PUBLIC_SUPABASE_ANON_KEY);

type ApproveStep = 'validate' | 'fetch' | 'update' | 'unknown';

/** An error that knows which approval step failed, so the admin UI can show why. */
class ApproveError extends Error {
	constructor(
		public step: ApproveStep,
		message: string,
		public status = 500,
		public details?: string
	) {
		super(message);
	}
}

function describePostgrestError(error: PostgrestError): string {
	return [
		error.message,
		error.code && `code: ${error.code}`,
		error.details && `details: ${error.details}`,
		error.hint && `hint: ${error.hint}`
	]
		.filter(Boolean)
		.join('\n');
}

export const POST: RequestHandler = async ({ request }) => {
	let id: number | undefined;

	try {
		try {
			({ id } = await request.json());
		} catch {
			throw new ApproveError('validate', 'Request body is not valid JSON', 400);
		}

		if (!id) {
			throw new ApproveError('validate', 'Submission ID is required', 400);
		}

		console.log(`Approving submission with ID: ${id}`);

		// Make sure the submission exists before approving it
		const { error: fetchError } = await supabase.from('places').select('id').eq('id', id).single();

		if (fetchError) {
			throw new ApproveError(
				'fetch',
				fetchError.code === 'PGRST116'
					? `Submission #${id} was not found (it may have been deleted)`
					: 'Failed to fetch submission data',
				fetchError.code === 'PGRST116' ? 404 : 500,
				describePostgrestError(fetchError)
			);
		}

		const updateData = {
			status: 'approved',
			updated_at: new Date().toISOString()
		};

		// Update the submission's approval status.
		// select() lets us detect updates silently blocked by RLS (0 rows changed).
		const { data: updated, error } = await supabase
			.from('places')
			.update(updateData)
			.eq('id', id)
			.select('id');

		if (error) {
			throw new ApproveError(
				'update',
				'Failed to approve submission in database',
				500,
				describePostgrestError(error)
			);
		}

		if (!updated || updated.length === 0) {
			throw new ApproveError(
				'update',
				'Database update changed no rows',
				500,
				'The update returned 0 rows. This usually means a Row Level Security policy on "places" blocks the update for this key.'
			);
		}

		return json({ success: true, message: 'Submission approved successfully' });
	} catch (err) {
		const error =
			err instanceof ApproveError
				? err
				: new ApproveError(
						'unknown',
						'Unexpected server error while approving',
						500,
						err instanceof Error ? (err.stack ?? err.message) : String(err)
					);

		console.error(`Error approving submission ${id ?? '?'} at step "${error.step}":`, error);

		return json(
			{ error: error.message, step: error.step, details: error.details },
			{ status: error.status }
		);
	}
};
